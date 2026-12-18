import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isNewerConversation,
  sanitizeDeviceId,
  type DeviceInfo,
  type DeviceShard,
  type PersistedConversation,
  type SyncPushRequest,
  type SyncPushResponse,
  type SyncSnapshotResponse,
} from './sync-types.js';

const HUB_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.0.0';
const MAX_BODY_BYTES = 24 * 1024 * 1024; // 24 MiB safety cap

export interface HubServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  token?: string;
  allowUnauthenticated?: boolean;
}

export interface HubServerHandle {
  server: http.Server;
  host: string;
  port: number;
  dataDir: string;
  close: () => Promise<void>;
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
    fs.renameSync(tmpPath, filePath);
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

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function loadShardsFromDisk(devicesDir: string): Map<string, DeviceShard> {
  const map = new Map<string, DeviceShard>();
  if (!fs.existsSync(devicesDir)) {
    return map;
  }
  const entries = fs.readdirSync(devicesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(devicesDir, entry.name);
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DeviceShard>;
      if (
        raw &&
        typeof raw.deviceId === 'string' &&
        raw.conversations &&
        typeof raw.conversations === 'object'
      ) {
        const safeId = sanitizeDeviceId(raw.deviceId);
        map.set(safeId, {
          version: 1,
          deviceId: safeId,
          deviceName:
            typeof raw.deviceName === 'string' && raw.deviceName.trim()
              ? raw.deviceName.trim()
              : safeId,
          updatedAt:
            typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
          conversations: raw.conversations,
        });
      }
    } catch (err) {
      console.warn(`Skipping unreadable device shard ${filePath}:`, err);
    }
  }
  return map;
}

export async function startHubServer(
  options: HubServerOptions = {},
): Promise<HubServerHandle> {
  const host = options.host?.trim() || '0.0.0.0';
  const port = options.port ?? 8787;
  const dataDir = path.resolve(options.dataDir?.trim() || './hub-data');
  const devicesDir = path.join(dataDir, 'devices');
  const token = options.token?.trim() || '';

  if (!token && !options.allowUnauthenticated) {
    throw new Error(
      'CACHE_HUB_TOKEN (--token) is required unless --allow-unauthenticated is set.',
    );
  }

  fs.mkdirSync(devicesDir, { recursive: true });
  const shards = loadShardsFromDisk(devicesDir);
  let revision = 1;
  let lastUpdatedAt = new Date().toISOString();

  const computeEtag = (excludeDevice?: string): string => {
    const raw = `${revision}:${lastUpdatedAt}:${excludeDevice || ''}`;
    return `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/health') {
      let totalConversations = 0;
      for (const shard of shards.values()) {
        totalConversations += Object.keys(shard.conversations).length;
      }
      sendJson(res, 200, {
        ok: true,
        service: 'agy-cache-monitor-hub',
        version: HUB_VERSION,
        devices: shards.size,
        conversations: totalConversations,
        updatedAt: lastUpdatedAt,
      });
      return;
    }

    if (token && !verifyBearerToken(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/v1/sync') {
      let body: SyncPushRequest;
      try {
        body = (await readJsonBody(req)) as SyncPushRequest;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { ok: false, error: msg });
        return;
      }

      if (
        !body ||
        typeof body.deviceId !== 'string' ||
        !body.deviceId.trim() ||
        !Array.isArray(body.conversations)
      ) {
        sendJson(res, 400, {
          ok: false,
          error: 'Expected { deviceId: string, conversations: PersistedConversation[] }',
        });
        return;
      }

      const deviceId = sanitizeDeviceId(body.deviceId);
      const deviceName =
        typeof body.deviceName === 'string' && body.deviceName.trim()
          ? body.deviceName.trim().slice(0, 64)
          : deviceId;
      const nowIso = new Date().toISOString();

      let shard = shards.get(deviceId);
      if (!shard || body.fullSync) {
        shard = {
          version: 1,
          deviceId,
          deviceName,
          updatedAt: nowIso,
          conversations: {},
        };
        shards.set(deviceId, shard);
      } else {
        shard.deviceName = deviceName;
        shard.updatedAt = nowIso;
      }

      let accepted = 0;
      for (const item of body.conversations) {
        if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
        const conv: PersistedConversation = {
          ...item,
          deviceId,
          deviceName,
        };
        const existing = shard.conversations[conv.id];
        if (body.fullSync || isNewerConversation(conv, existing)) {
          shard.conversations[conv.id] = conv;
          accepted += 1;
        }
      }

      writeJsonAtomic(path.join(devicesDir, `${deviceId}.json`), shard);
      revision += 1;
      lastUpdatedAt = nowIso;

      const resp: SyncPushResponse = {
        ok: true,
        deviceId,
        deviceName,
        updatedAt: nowIso,
        accepted,
        totalForDevice: Object.keys(shard.conversations).length,
      };
      sendJson(res, 200, resp);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/v1/snapshot') {
      const excludeRaw = url.searchParams.get('exclude_device')?.trim() || '';
      const excludeId = excludeRaw ? sanitizeDeviceId(excludeRaw) : '';
      const etag = computeEtag(excludeId);
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && ifNoneMatch === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      const devices: DeviceInfo[] = [];
      const conversations: PersistedConversation[] = [];
      for (const shard of shards.values()) {
        if (excludeId && shard.deviceId === excludeId) continue;
        const convList = Object.values(shard.conversations);
        devices.push({
          deviceId: shard.deviceId,
          deviceName: shard.deviceName,
          lastSyncAt: shard.updatedAt,
          conversationCount: convList.length,
        });
        for (const conv of convList) {
          conversations.push({
            ...conv,
            deviceId: shard.deviceId,
            deviceName: shard.deviceName,
          });
        }
      }

      const snapshot: SyncSnapshotResponse = {
        version: 1,
        generatedAt: new Date().toISOString(),
        devices,
        conversations,
      };
      sendJson(res, 200, snapshot, { ETag: etag });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    host,
    port: actualPort,
    dataDir,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function parseCliArgs(argv: string[]): HubServerOptions {
  const opts: HubServerOptions = {
    host: process.env.CACHE_HUB_HOST?.trim() || '0.0.0.0',
    port: process.env.CACHE_HUB_PORT ? Number(process.env.CACHE_HUB_PORT) : 8787,
    dataDir: process.env.CACHE_HUB_DATA_DIR?.trim() || './hub-data',
    token: process.env.CACHE_HUB_TOKEN?.trim() || '',
    allowUnauthenticated: process.env.CACHE_HUB_ALLOW_UNAUTH === '1',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-unauthenticated') {
      opts.allowUnauthenticated = true;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
    } else if (arg === '--port' && i + 1 < argv.length) {
      opts.port = Number(argv[++i]);
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--host' && i + 1 < argv.length) {
      opts.host = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith('--token=')) {
      opts.token = arg.slice('--token='.length);
    } else if (arg === '--token' && i + 1 < argv.length) {
      opts.token = argv[++i];
    }
  }
  return opts;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  startHubServer(opts)
    .then((handle) => {
      console.log(
        `agy-cache-monitor Hub listening on http://${handle.host}:${handle.port} (dataDir=${handle.dataDir})`,
      );
      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start agy-cache-monitor Hub:', err);
      process.exit(1);
    });
}
