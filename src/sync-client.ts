import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sanitizeDeviceId,
  type DeviceInfo,
  type PersistedConversation,
  type SyncPushRequest,
  type SyncPushResponse,
  type SyncSnapshotResponse,
  type SyncStatus,
} from './sync-types.js';

export interface HubClientConfig {
  hubUrl?: string;
  token?: string;
  deviceId?: string;
  deviceName?: string;
}

interface HubFileConfig {
  hubUrl?: string;
  token?: string;
  deviceId?: string;
  deviceName?: string;
}

interface DeviceIdentityFile {
  deviceId: string;
  deviceName: string;
}

interface SyncCursorEntry {
  mtimeMs: number;
  deleted: boolean;
}

interface SyncStateFile {
  version: 1;
  lastPushed: Record<string, SyncCursorEntry>;
}

interface RemoteCacheFile {
  version: 1;
  etag: string;
  updatedAt: string;
  devices: DeviceInfo[];
  conversations: PersistedConversation[];
}

const REQUEST_TIMEOUT_MS = 5_000;

let cliOverrides: HubClientConfig = {};
let syncInFlight: Promise<void> | null = null;
let syncQueued = false;
let lastPushAt: string | undefined;
let lastPullAt: string | undefined;
let lastError: string | undefined;

let cachedRemotePath = '';
let cachedRemoteMtimeMs = 0;
let cachedRemoteSize = -1;
let cachedRemoteData: {
  devices: DeviceInfo[];
  conversations: PersistedConversation[];
} = { devices: [], conversations: [] };

export function setHubClientConfig(config: HubClientConfig): void {
  cliOverrides = { ...cliOverrides, ...config };
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // brief synchronous backoff for Windows rename EPERM/EBUSY
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const text = JSON.stringify(payload);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let renamed = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EBUSY') {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (!renamed) {
      throw lastErr;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore
    }
  }
}

function resolveHubConfig(dataDir: string): {
  hubUrl: string;
  token: string;
  deviceId: string;
  deviceName: string;
} {
  const fileCfg = readJsonSafe<HubFileConfig>(path.join(dataDir, 'hub.json')) || {};
  const rawUrl =
    cliOverrides.hubUrl?.trim() ||
    process.env.CACHE_HUB_URL?.trim() ||
    fileCfg.hubUrl?.trim() ||
    '';
  const hubUrl = rawUrl.replace(/\/+$/, '');
  const token =
    cliOverrides.token?.trim() ||
    process.env.CACHE_HUB_TOKEN?.trim() ||
    fileCfg.token?.trim() ||
    '';

  const hostFallback = os.hostname() || 'local-device';
  const deviceFilePath = path.join(dataDir, 'device.json');
  const persistedIdentity = readJsonSafe<DeviceIdentityFile>(deviceFilePath);

  const explicitId =
    cliOverrides.deviceId?.trim() ||
    process.env.CACHE_DEVICE_ID?.trim() ||
    fileCfg.deviceId?.trim() ||
    '';
  const explicitName =
    cliOverrides.deviceName?.trim() ||
    process.env.CACHE_DEVICE_NAME?.trim() ||
    fileCfg.deviceName?.trim() ||
    '';

  const deviceId = sanitizeDeviceId(
    explicitId || persistedIdentity?.deviceId || hostFallback,
  );
  const deviceName =
    explicitName || persistedIdentity?.deviceName || hostFallback;

  if (
    !persistedIdentity ||
    (explicitId && persistedIdentity.deviceId !== deviceId) ||
    (explicitName && persistedIdentity.deviceName !== deviceName)
  ) {
    try {
      writeJsonAtomic(deviceFilePath, { deviceId, deviceName });
    } catch {
      // non-fatal if dataDir is read-only
    }
  }

  return { hubUrl, token, deviceId, deviceName };
}

export function getLocalDeviceIdentity(dataDir: string): {
  deviceId: string;
  deviceName: string;
} {
  const { deviceId, deviceName } = resolveHubConfig(dataDir);
  return { deviceId, deviceName };
}

export function loadRemoteCache(dataDir: string): {
  devices: DeviceInfo[];
  conversations: PersistedConversation[];
} {
  const cachePath = path.join(dataDir, 'remote-cache.json');
  let st: fs.Stats;
  try {
    st = fs.statSync(cachePath);
    if (!st.isFile()) {
      return { devices: [], conversations: [] };
    }
  } catch {
    return { devices: [], conversations: [] };
  }

  if (
    cachedRemotePath === cachePath &&
    cachedRemoteMtimeMs === st.mtimeMs &&
    cachedRemoteSize === st.size
  ) {
    return cachedRemoteData;
  }

  const parsed = readJsonSafe<RemoteCacheFile>(cachePath);
  if (!parsed || !Array.isArray(parsed.conversations)) {
    return { devices: [], conversations: [] };
  }

  cachedRemotePath = cachePath;
  cachedRemoteMtimeMs = st.mtimeMs;
  cachedRemoteSize = st.size;
  cachedRemoteData = {
    devices: Array.isArray(parsed.devices) ? parsed.devices : [],
    conversations: parsed.conversations,
  };
  return cachedRemoteData;
}

export function getSyncStatus(dataDir: string): SyncStatus {
  const cfg = resolveHubConfig(dataDir);
  const remote = loadRemoteCache(dataDir);
  return {
    enabled: cfg.hubUrl.length > 0,
    hubUrl: cfg.hubUrl || undefined,
    deviceId: cfg.deviceId,
    deviceName: cfg.deviceName,
    lastPushAt,
    lastPullAt,
    lastError,
    remoteDevices: remote.devices,
  };
}

async function performSyncCycle(
  dataDir: string,
  localConversations: Record<string, PersistedConversation>,
): Promise<void> {
  const cfg = resolveHubConfig(dataDir);
  if (!cfg.hubUrl) return;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }

  // 1. Push changed local conversations
  const statePath = path.join(dataDir, 'sync-state.json');
  const syncState = readJsonSafe<SyncStateFile>(statePath) || {
    version: 1,
    lastPushed: {},
  };

  const toPush: PersistedConversation[] = [];
  for (const conv of Object.values(localConversations)) {
    const prev = syncState.lastPushed[conv.id];
    if (!prev || prev.mtimeMs !== conv.mtimeMs || prev.deleted !== conv.deleted) {
      toPush.push({
        ...conv,
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
      });
    }
  }

  if (toPush.length > 0) {
    const pushBody: SyncPushRequest = {
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      conversations: toPush,
    };
    const res = await fetch(`${cfg.hubUrl}/api/v1/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify(pushBody),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub push failed (${res.status}): ${text.slice(0, 160)}`);
    }
    const pushResp = (await res.json()) as SyncPushResponse;
    if (!pushResp.ok) {
      throw new Error('Hub push returned ok=false');
    }
    for (const conv of toPush) {
      syncState.lastPushed[conv.id] = {
        mtimeMs: conv.mtimeMs,
        deleted: conv.deleted,
      };
    }
    writeJsonAtomic(statePath, syncState);
    lastPushAt = new Date().toISOString();
  }

  // 2. Pull remote devices snapshot
  const cachePath = path.join(dataDir, 'remote-cache.json');
  const existingCache = readJsonSafe<RemoteCacheFile>(cachePath);
  const pullHeaders: Record<string, string> = {};
  if (cfg.token) {
    pullHeaders.Authorization = `Bearer ${cfg.token}`;
  }
  if (existingCache?.etag) {
    pullHeaders['If-None-Match'] = existingCache.etag;
  }

  const snapUrl = `${cfg.hubUrl}/api/v1/snapshot?exclude_device=${encodeURIComponent(cfg.deviceId)}`;
  const snapRes = await fetch(snapUrl, {
    method: 'GET',
    headers: pullHeaders,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (snapRes.status === 304) {
    lastPullAt = new Date().toISOString();
    lastError = undefined;
    return;
  }

  if (!snapRes.ok) {
    const text = await snapRes.text().catch(() => '');
    throw new Error(`Hub pull failed (${snapRes.status}): ${text.slice(0, 160)}`);
  }

  const snapshot = (await snapRes.json()) as SyncSnapshotResponse;
  const etag = snapRes.headers.get('etag') || '';
  const nextCache: RemoteCacheFile = {
    version: 1,
    etag,
    updatedAt: snapshot.generatedAt || new Date().toISOString(),
    devices: Array.isArray(snapshot.devices) ? snapshot.devices : [],
    conversations: Array.isArray(snapshot.conversations) ? snapshot.conversations : [],
  };
  writeJsonAtomic(cachePath, nextCache);
  cachedRemotePath = '';
  lastPullAt = new Date().toISOString();
  lastError = undefined;
}

let lastSyncAttemptMs = 0;

export function triggerHubSync(
  dataDir: string,
  getLocalConversations: () => Record<string, PersistedConversation>,
  minIntervalMs = 0,
): Promise<void> {
  const cfg = resolveHubConfig(dataDir);
  if (!cfg.hubUrl) {
    return Promise.resolve();
  }

  const now = Date.now();
  if (minIntervalMs > 0 && now - lastSyncAttemptMs < minIntervalMs) {
    return syncInFlight ?? Promise.resolve();
  }

  if (syncInFlight) {
    syncQueued = true;
    return syncInFlight;
  }

  lastSyncAttemptMs = now;

  const run = async () => {
    try {
      await performSyncCycle(dataDir, getLocalConversations());
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      syncInFlight = null;
      if (syncQueued) {
        syncQueued = false;
        void triggerHubSync(dataDir, getLocalConversations);
      }
    }
  };

  syncInFlight = run();
  return syncInFlight;
}
