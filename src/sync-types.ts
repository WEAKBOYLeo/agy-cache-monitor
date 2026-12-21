export interface StepMetric {
  stepIndex: number;
  type: string;
  model: string;
  createdAt: string;
  localDate: string;
  uncachedInput: number;
  cacheRead: number;
  totalInput: number;
  outputTokens: number;
  hitRate: number | null;
  isColdStart: boolean;
}

export interface ModelUsageBucket {
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  stepCount: number;
  coldCacheCount: number;
}

export interface DailyBucket {
  totalTokens?: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  stepCount: number;
  coldCacheCount: number;
  byModel?: Record<string, ModelUsageBucket>;
}

export interface PersistedConversation {
  id: string;
  title: string;
  model: string;
  updatedAt: string;
  localDate: string;
  mtimeMs: number;
  size: number;
  deleted: boolean;
  deletedAt?: string;
  deviceId?: string;
  deviceName?: string;
  stepCount: number;
  checkpointCount: number;
  coldCacheCount: number;
  totalTokens?: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  overallHitRate: number;
  latestHitRate: number | null;
  daily: Record<string, DailyBucket>;
  hourly?: Record<string, DailyBucket>;
  byModel?: Record<string, ModelUsageBucket>;
  recentSteps: StepMetric[];
}

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  lastSyncAt: string;
  conversationCount: number;
}

export interface DeviceShard {
  version: 1;
  deviceId: string;
  deviceName: string;
  updatedAt: string;
  conversations: Record<string, PersistedConversation>;
}

export interface SyncPushRequest {
  deviceId: string;
  deviceName?: string;
  conversations: PersistedConversation[];
  fullSync?: boolean;
}

export interface SyncPushResponse {
  ok: boolean;
  deviceId: string;
  deviceName: string;
  updatedAt: string;
  accepted: number;
  totalForDevice: number;
}

export interface SyncSnapshotResponse {
  version: 1;
  generatedAt: string;
  devices: DeviceInfo[];
  conversations: PersistedConversation[];
}

export interface SyncStatus {
  enabled: boolean;
  hubUrl?: string;
  deviceId: string;
  deviceName: string;
  lastPushAt?: string;
  lastPullAt?: string;
  lastError?: string;
  remoteDevices: DeviceInfo[];
}

/**
 * Determine whether an incoming conversation record is newer than an existing one.
 */
export function isNewerConversation(
  incoming: PersistedConversation,
  existing: PersistedConversation | undefined,
): boolean {
  if (!existing) return true;
  if (incoming.mtimeMs > existing.mtimeMs) return true;
  if (
    incoming.mtimeMs === existing.mtimeMs &&
    incoming.deleted &&
    !existing.deleted
  ) {
    return true;
  }
  if (
    incoming.mtimeMs === existing.mtimeMs &&
    incoming.deleted === existing.deleted &&
    incoming.stepCount > existing.stepCount
  ) {
    return true;
  }
  return false;
}

export function sanitizeDeviceId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  return cleaned.slice(0, 64) || 'unknown-device';
}

const THINKING_INTENSITY_SUFFIX_RE =
  /(?:\s*\((?:extra[-_\s]?high|xhigh|high|medium|low|minimal)\)|-(?:extra[-_]?high|xhigh|high|medium|low|minimal))$/i;

export function normalizeModelName(rawModel: string | null | undefined): string {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return 'unknown';
  const stripped = trimmed.replace(THINKING_INTENSITY_SUFFIX_RE, '').trim();
  return stripped || trimmed;
}
