import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  hitRate: number;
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

export interface ModelUsageSummary {
  model: string;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  hitRate: number;
  shareOfTotalTokens: number;
  stepCount: number;
  coldCacheCount: number;
  conversationCount: number;
  lastUsedAt: string;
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
  byModel?: Record<string, ModelUsageBucket>;
  recentSteps: StepMetric[];
}

export interface PersistedStore {
  version: 1;
  updatedAt: string;
  conversations: Record<string, PersistedConversation>;
}

export interface ConversationSummaryItem {
  id: string;
  title: string;
  updatedAt: string;
  localDate: string;
  mtimeMs: number;
  model: string;
  deleted: boolean;
  deletedAt?: string;
  stepCount: number;
  checkpointCount: number;
  coldCacheCount: number;
  overallHitRate: number;
  latestHitRate: number | null;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
}

export interface ConversationSummaryDetail {
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  overallHitRate: number;
  stepCount: number;
  checkpointCount: number;
  coldCacheCount: number;
  model: string;
  updatedAt: string;
  deleted: boolean;
  deletedAt?: string;
}

export interface DailyTrendPoint {
  date: string;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  hitRate: number | null;
  stepCount: number;
  coldCacheCount: number;
  conversationCount: number;
  models: Record<string, ModelUsageBucket>;
}

export interface PeriodSummary {
  last7dHitRate: number | null;
  last30dHitRate: number | null;
  last90dHitRate: number | null;
}

export interface GlobalSummary {
  totalConversations: number;
  activeConversations: number;
  deletedConversations: number;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  totalSteps: number;
  overallHitRate: number;
}

export interface PersistenceInfo {
  enabled: boolean;
  filePath: string;
  persistedConversations: number;
  deletedConversations: number;
}

export interface CacheStatsResult {
  generatedAt: string;
  brainDir: string;
  todayDate: string;
  todaySummary: DailyTrendPoint;
  periodSummary: PeriodSummary;
  dailyTrends: DailyTrendPoint[];
  modelUsage: ModelUsageSummary[];
  autoFollow: boolean;
  selectedId: string | null;
  selectedTitle: string;
  summary: ConversationSummaryDetail;
  latestStep: StepMetric | null;
  recentSteps: StepMetric[];
  conversations: ConversationSummaryItem[];
  globalSummary: GlobalSummary;
  persistence: PersistenceInfo;
}

interface ParsedTranscript {
  id: string;
  title: string;
  updatedAt: string;
  localDate: string;
  mtimeMs: number;
  size: number;
  model: string;
  steps: StepMetric[];
  daily: Record<string, DailyBucket>;
  byModel: Record<string, ModelUsageBucket>;
  checkpointCount: number;
  coldCacheCount: number;
  totalUncachedInput: number;
  totalCacheRead: number;
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
  overallHitRate: number;
  latestHitRate: number | null;
}

const PERSISTED_STEPS_CAP = 40;
const DELETED_PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

let customDataDir: string | null = null;
let cachedStore: PersistedStore | null = null;
let loadedStorePath = '';

export function setDataDir(dir: string): void {
  const trimmed = dir.trim();
  if (!trimmed) return;
  const resolved = path.resolve(trimmed);
  if (customDataDir !== resolved) {
    customDataDir = resolved;
    cachedStore = null;
    loadedStorePath = '';
  }
}

export function getDataDir(): string {
  if (customDataDir) {
    return customDataDir;
  }
  if (process.env.CACHE_MONITOR_DATA_DIR?.trim()) {
    return path.resolve(process.env.CACHE_MONITOR_DATA_DIR.trim());
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'cache-monitor',
  );
}

export function getHistoryFilePath(): string {
  return path.join(getDataDir(), 'history.json');
}

export function getBrainDir(): string {
  return (
    process.env.AGY_BRAIN_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain')
  );
}

function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toLocalDateKey(isoOrMs: string | number): string {
  const d =
    typeof isoOrMs === 'number'
      ? new Date(isoOrMs)
      : isoOrMs
        ? new Date(isoOrMs)
        : new Date(NaN);
  if (Number.isNaN(d.getTime())) {
    return formatLocalDate(new Date());
  }
  return formatLocalDate(d);
}

function extractTitle(rawContent: unknown, fallbackId: string): string {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    return fallbackId.slice(0, 8);
  }
  const match = rawContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const body = match ? match[1] : rawContent;
  const firstLine =
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) || '';
  if (!firstLine) {
    return fallbackId.slice(0, 8);
  }
  return firstLine.length > 64 ? `${firstLine.slice(0, 61)}...` : firstLine;
}

function createEmptyModelBucket(): ModelUsageBucket {
  return {
    totalTokens: 0,
    totalInput: 0,
    totalCacheRead: 0,
    totalUncachedInput: 0,
    totalOutput: 0,
    stepCount: 0,
    coldCacheCount: 0,
  };
}

function addModelUsageStep(
  map: Record<string, ModelUsageBucket>,
  model: string,
  totalInput: number,
  cacheRead: number,
  uncachedInput: number,
  outputTokens: number,
  isColdStart: boolean,
): void {
  const key = model || 'unknown';
  let bucket = map[key];
  if (!bucket) {
    bucket = createEmptyModelBucket();
    map[key] = bucket;
  }
  bucket.totalInput += totalInput;
  bucket.totalCacheRead += cacheRead;
  bucket.totalUncachedInput += uncachedInput;
  bucket.totalOutput += outputTokens;
  bucket.totalTokens += totalInput + outputTokens;
  bucket.stepCount += 1;
  if (isColdStart) {
    bucket.coldCacheCount += 1;
  }
}

function mergeModelBucket(
  targetMap: Record<string, ModelUsageBucket>,
  model: string,
  src: Partial<ModelUsageBucket>,
): void {
  const key = model || 'unknown';
  let target = targetMap[key];
  if (!target) {
    target = createEmptyModelBucket();
    targetMap[key] = target;
  }
  const input = src.totalInput ?? 0;
  const output = src.totalOutput ?? 0;
  target.totalInput += input;
  target.totalCacheRead += src.totalCacheRead ?? 0;
  target.totalUncachedInput += src.totalUncachedInput ?? 0;
  target.totalOutput += output;
  target.totalTokens += src.totalTokens ?? input + output;
  target.stepCount += src.stepCount ?? 0;
  target.coldCacheCount += src.coldCacheCount ?? 0;
}

function parseTranscriptFile(
  id: string,
  filePath: string,
  mtimeMs: number,
  size: number,
): ParsedTranscript | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let title = '';
  let lastModel = '';
  let lastCreatedAt = '';
  let checkpointCount = 0;
  let coldCacheCount = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  const steps: StepMetric[] = [];
  const daily: Record<string, DailyBucket> = {};
  const byModel: Record<string, ModelUsageBucket> = {};

  const fallbackDate = toLocalDateKey(mtimeMs);
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Ignore partially written trailing lines
      continue;
    }

    const type = typeof entry.type === 'string' ? entry.type : '';
    const createdAt =
      typeof entry.created_at === 'string' ? entry.created_at : '';
    if (createdAt) {
      lastCreatedAt = createdAt;
    }

    if (!title && type === 'USER_INPUT') {
      title = extractTitle(entry.content, id);
    }

    const hasInput = typeof entry.input_tokens === 'number';
    const hasCacheRead = typeof entry.cache_read_tokens === 'number';
    if (!hasInput && !hasCacheRead) {
      continue;
    }

    const uncachedInput = hasInput ? Math.max(0, entry.input_tokens as number) : 0;
    const cacheRead = hasCacheRead
      ? Math.max(0, entry.cache_read_tokens as number)
      : 0;
    const outputTokens =
      typeof entry.output_tokens === 'number'
        ? Math.max(0, entry.output_tokens)
        : 0;
    const totalInput = uncachedInput + cacheRead;
    const hitRate = totalInput > 0 ? cacheRead / totalInput : 0;

    const model =
      typeof entry.model === 'string' && entry.model
        ? entry.model
        : lastModel || 'unknown';
    if (typeof entry.model === 'string' && entry.model) {
      lastModel = entry.model;
    }

    if (type === 'CHECKPOINT') {
      checkpointCount += 1;
    }

    const isColdStart = steps.length > 0 && cacheRead === 0 && uncachedInput > 0;
    if (isColdStart) {
      coldCacheCount += 1;
    }

    totalUncachedInput += uncachedInput;
    totalCacheRead += cacheRead;
    totalOutput += outputTokens;

    const localDate = createdAt ? toLocalDateKey(createdAt) : fallbackDate;

    const stepTotalTokens = totalInput + outputTokens;

    let bucket = daily[localDate];
    if (!bucket) {
      bucket = {
        totalTokens: 0,
        totalInput: 0,
        totalCacheRead: 0,
        totalUncachedInput: 0,
        totalOutput: 0,
        stepCount: 0,
        coldCacheCount: 0,
        byModel: {},
      };
      daily[localDate] = bucket;
    }
    bucket.totalInput += totalInput;
    bucket.totalCacheRead += cacheRead;
    bucket.totalUncachedInput += uncachedInput;
    bucket.totalOutput += outputTokens;
    bucket.totalTokens = (bucket.totalTokens ?? 0) + stepTotalTokens;
    bucket.stepCount += 1;
    if (isColdStart) {
      bucket.coldCacheCount += 1;
    }
    if (!bucket.byModel) {
      bucket.byModel = {};
    }
    addModelUsageStep(
      bucket.byModel,
      model,
      totalInput,
      cacheRead,
      uncachedInput,
      outputTokens,
      isColdStart,
    );
    addModelUsageStep(
      byModel,
      model,
      totalInput,
      cacheRead,
      uncachedInput,
      outputTokens,
      isColdStart,
    );

    steps.push({
      stepIndex:
        typeof entry.step_index === 'number' ? entry.step_index : steps.length,
      type: type || 'MODEL',
      model,
      createdAt,
      localDate,
      uncachedInput,
      cacheRead,
      totalInput,
      outputTokens,
      hitRate,
      isColdStart,
    });
  }

  const totalInput = totalUncachedInput + totalCacheRead;
  const totalTokens = totalInput + totalOutput;
  const overallHitRate = totalInput > 0 ? totalCacheRead / totalInput : 0;
  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const updatedAt = lastCreatedAt || new Date(mtimeMs).toISOString();

  return {
    id,
    title: title || id.slice(0, 8),
    updatedAt,
    localDate: toLocalDateKey(updatedAt),
    mtimeMs,
    size,
    model: lastModel || 'unknown',
    steps,
    daily,
    byModel,
    checkpointCount,
    coldCacheCount,
    totalUncachedInput,
    totalCacheRead,
    totalInput,
    totalOutput,
    totalTokens,
    overallHitRate,
    latestHitRate: latestStep ? latestStep.hitRate : null,
  };
}

function createEmptyStore(): PersistedStore {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    conversations: {},
  };
}

function loadStore(): PersistedStore {
  const historyPath = getHistoryFilePath();
  if (cachedStore && loadedStorePath === historyPath) {
    return cachedStore;
  }

  loadedStorePath = historyPath;
  if (!fs.existsSync(historyPath)) {
    cachedStore = createEmptyStore();
    return cachedStore;
  }

  try {
    const raw = fs.readFileSync(historyPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedStore>;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.conversations &&
      typeof parsed.conversations === 'object'
    ) {
      cachedStore = {
        version: 1,
        updatedAt:
          typeof parsed.updatedAt === 'string'
            ? parsed.updatedAt
            : new Date().toISOString(),
        conversations: parsed.conversations as Record<
          string,
          PersistedConversation
        >,
      };
      return cachedStore;
    }
    throw new Error('Invalid history store format');
  } catch (err) {
    const backupPath = `${historyPath}.corrupted.${Date.now()}`;
    try {
      fs.renameSync(historyPath, backupPath);
      console.error(
        `Backed up corrupted cache-monitor history to ${backupPath}:`,
        err,
      );
    } catch {
      // ignore backup failure
    }
    cachedStore = createEmptyStore();
    return cachedStore;
  }
}

function saveStoreAtomic(store: PersistedStore): void {
  const historyPath = getHistoryFilePath();
  const dir = path.dirname(historyPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${historyPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(store), 'utf8');
  fs.renameSync(tmpPath, historyPath);
}

function pruneOldDeletedSteps(store: PersistedStore, nowMs: number): boolean {
  let changed = false;
  for (const conv of Object.values(store.conversations)) {
    if (
      conv.deleted &&
      conv.recentSteps.length > 0 &&
      nowMs - conv.mtimeMs > DELETED_PRUNE_AGE_MS
    ) {
      conv.recentSteps = [];
      changed = true;
    }
  }
  return changed;
}

function toPersistedConversation(
  parsed: ParsedTranscript,
): PersistedConversation {
  return {
    id: parsed.id,
    title: parsed.title,
    model: parsed.model,
    updatedAt: parsed.updatedAt,
    localDate: parsed.localDate,
    mtimeMs: parsed.mtimeMs,
    size: parsed.size,
    deleted: false,
    stepCount: parsed.steps.length,
    checkpointCount: parsed.checkpointCount,
    coldCacheCount: parsed.coldCacheCount,
    totalTokens: parsed.totalTokens,
    totalInput: parsed.totalInput,
    totalCacheRead: parsed.totalCacheRead,
    totalUncachedInput: parsed.totalUncachedInput,
    totalOutput: parsed.totalOutput,
    overallHitRate: parsed.overallHitRate,
    latestHitRate: parsed.latestHitRate,
    daily: parsed.daily,
    byModel: parsed.byModel,
    recentSteps: parsed.steps.slice(-PERSISTED_STEPS_CAP),
  };
}

export function syncTranscripts(): PersistedStore {
  const store = loadStore();
  const brainDir = getBrainDir();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let dirty = false;

  let dirEntries: fs.Dirent[] = [];
  let brainReadable = true;
  try {
    dirEntries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    brainReadable = false;
  }

  const seenIds = new Set<string>();

  if (brainReadable) {
    for (const dirent of dirEntries) {
      if (!dirent.isDirectory()) continue;
      const id = dirent.name;
      const filePath = path.join(
        brainDir,
        id,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      seenIds.add(id);
      const existing = store.conversations[id];
      const needsReparse =
        !existing ||
        existing.deleted ||
        !existing.byModel ||
        existing.mtimeMs !== stat.mtimeMs ||
        existing.size !== stat.size;

      if (needsReparse) {
        const parsed = parseTranscriptFile(id, filePath, stat.mtimeMs, stat.size);
        if (parsed) {
          store.conversations[id] = toPersistedConversation(parsed);
          dirty = true;
        }
      }
    }

    for (const conv of Object.values(store.conversations)) {
      if (!conv.deleted && !seenIds.has(conv.id)) {
        conv.deleted = true;
        conv.deletedAt = nowIso;
        dirty = true;
      }
    }
  }

  if (pruneOldDeletedSteps(store, nowMs)) {
    dirty = true;
  }

  if (dirty) {
    store.updatedAt = nowIso;
    try {
      saveStoreAtomic(store);
    } catch (err) {
      console.error('Failed to persist cache-monitor history:', err);
    }
  }

  return store;
}

export interface BackgroundSyncHandle {
  stop: () => void;
}

export function startBackgroundSync(): BackgroundSyncHandle {
  let stopped = false;
  let pendingSync = false;
  let debounceTimer: NodeJS.Timeout | null = null;
  const watchers = new Map<string, fs.FSWatcher>();

  const scheduleSync = () => {
    if (stopped) return;
    pendingSync = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (stopped) return;
      pendingSync = false;
      const store = syncTranscripts();
      refreshWatchers(store);
    }, 2000);
    debounceTimer.unref();
  };

  const ensureWatcher = (dirPath: string, desired: Set<string>) => {
    desired.add(dirPath);
    if (watchers.has(dirPath)) return;
    try {
      if (!fs.existsSync(dirPath)) return;
      const watcher = fs.watch(dirPath, () => {
        scheduleSync();
      });
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(dirPath);
      });
      watchers.set(dirPath, watcher);
    } catch {
      // Ignore watch errors on transient or unsupported directories
    }
  };

  const refreshWatchers = (store: PersistedStore) => {
    if (stopped) return;
    const desired = new Set<string>();
    const brainDir = getBrainDir();
    ensureWatcher(brainDir, desired);

    const activeRecent = Object.values(store.conversations)
      .filter((c) => !c.deleted)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 5);

    for (const conv of activeRecent) {
      const logsDir = path.join(brainDir, conv.id, '.system_generated', 'logs');
      ensureWatcher(logsDir, desired);
    }

    for (const [dirPath, watcher] of watchers.entries()) {
      if (!desired.has(dirPath)) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watchers.delete(dirPath);
      }
    }
  };

  const initialStore = syncTranscripts();
  refreshWatchers(initialStore);

  const fallbackTimer = setInterval(() => {
    if (stopped) return;
    pendingSync = false;
    const store = syncTranscripts();
    refreshWatchers(store);
  }, 15_000);
  fallbackTimer.unref();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      clearInterval(fallbackTimer);
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
      watchers.clear();
      if (pendingSync) {
        pendingSync = false;
        syncTranscripts();
      }
    },
  };
}

function toConversationSummaryItem(
  item: PersistedConversation,
): ConversationSummaryItem {
  const totalTokens = item.totalTokens ?? item.totalInput + item.totalOutput;
  return {
    id: item.id,
    title: item.title,
    updatedAt: item.updatedAt,
    localDate: item.localDate,
    mtimeMs: item.mtimeMs,
    model: item.model,
    deleted: item.deleted,
    deletedAt: item.deletedAt,
    stepCount: item.stepCount,
    checkpointCount: item.checkpointCount,
    coldCacheCount: item.coldCacheCount,
    overallHitRate: item.overallHitRate,
    latestHitRate: item.latestHitRate,
    totalTokens,
    totalInput: item.totalInput,
    totalCacheRead: item.totalCacheRead,
    totalUncachedInput: item.totalUncachedInput,
    totalOutput: item.totalOutput,
  };
}

function buildDailyTrends(
  conversations: PersistedConversation[],
  days = 90,
): DailyTrendPoint[] {
  const safeDays = Math.max(1, Math.floor(days));
  const today = new Date();
  today.setHours(12, 0, 0, 0);

  const bucketMap = new Map<
    string,
    {
      point: DailyTrendPoint;
      convIds: Set<string>;
    }
  >();
  const orderedDates: string[] = [];

  for (let offset = safeDays - 1; offset >= 0; offset -= 1) {
    const d = new Date(today);
    d.setDate(today.getDate() - offset);
    const key = formatLocalDate(d);
    orderedDates.push(key);
    bucketMap.set(key, {
      point: {
        date: key,
        totalTokens: 0,
        totalInput: 0,
        totalCacheRead: 0,
        totalUncachedInput: 0,
        totalOutput: 0,
        hitRate: null,
        stepCount: 0,
        coldCacheCount: 0,
        conversationCount: 0,
        models: {},
      },
      convIds: new Set<string>(),
    });
  }

  for (const conv of conversations) {
    const daily = conv.daily || {};
    for (const [dateKey, dayBucket] of Object.entries(daily)) {
      const target = bucketMap.get(dateKey);
      if (!target) continue;
      target.point.totalInput += dayBucket.totalInput;
      target.point.totalCacheRead += dayBucket.totalCacheRead;
      target.point.totalUncachedInput += dayBucket.totalUncachedInput;
      target.point.totalOutput += dayBucket.totalOutput;
      target.point.totalTokens +=
        dayBucket.totalTokens ?? dayBucket.totalInput + dayBucket.totalOutput;
      target.point.stepCount += dayBucket.stepCount;
      target.point.coldCacheCount += dayBucket.coldCacheCount;
      if (dayBucket.stepCount > 0) {
        target.convIds.add(conv.id);
      }
      if (dayBucket.byModel && Object.keys(dayBucket.byModel).length > 0) {
        for (const [modelName, mBucket] of Object.entries(dayBucket.byModel)) {
          mergeModelBucket(target.point.models, modelName, mBucket);
        }
      } else if (dayBucket.stepCount > 0 || dayBucket.totalInput > 0) {
        mergeModelBucket(
          target.point.models,
          conv.model || 'unknown',
          dayBucket,
        );
      }
    }
  }

  return orderedDates.map((key) => {
    const bucket = bucketMap.get(key)!;
    const { point, convIds } = bucket;
    point.conversationCount = convIds.size;
    point.hitRate =
      point.stepCount > 0 && point.totalInput > 0
        ? point.totalCacheRead / point.totalInput
        : null;
    return point;
  });
}

function buildModelUsage(
  conversations: PersistedConversation[],
): ModelUsageSummary[] {
  const agg = new Map<
    string,
    {
      bucket: ModelUsageBucket;
      convIds: Set<string>;
      lastUsedMs: number;
      lastUsedAt: string;
    }
  >();

  let grandTotalTokens = 0;

  for (const conv of conversations) {
    const hasByModel =
      conv.byModel && Object.keys(conv.byModel).length > 0;
    const entries: Array<[string, Partial<ModelUsageBucket>]> = hasByModel
      ? Object.entries(conv.byModel!)
      : conv.stepCount > 0 || conv.totalInput > 0 || conv.totalOutput > 0
        ? [
            [
              conv.model || 'unknown',
              {
                totalTokens:
                  conv.totalTokens ?? conv.totalInput + conv.totalOutput,
                totalInput: conv.totalInput,
                totalCacheRead: conv.totalCacheRead,
                totalUncachedInput: conv.totalUncachedInput,
                totalOutput: conv.totalOutput,
                stepCount: conv.stepCount,
                coldCacheCount: conv.coldCacheCount,
              },
            ],
          ]
        : [];

    for (const [rawModel, src] of entries) {
      const model = rawModel || 'unknown';
      const stepCount = src.stepCount ?? 0;
      const input = src.totalInput ?? 0;
      const output = src.totalOutput ?? 0;
      const tokens = src.totalTokens ?? input + output;
      if (stepCount === 0 && tokens === 0) continue;

      let item = agg.get(model);
      if (!item) {
        item = {
          bucket: createEmptyModelBucket(),
          convIds: new Set<string>(),
          lastUsedMs: -1,
          lastUsedAt: '',
        };
        agg.set(model, item);
      }
      item.bucket.totalInput += input;
      item.bucket.totalCacheRead += src.totalCacheRead ?? 0;
      item.bucket.totalUncachedInput += src.totalUncachedInput ?? 0;
      item.bucket.totalOutput += output;
      item.bucket.totalTokens += tokens;
      item.bucket.stepCount += stepCount;
      item.bucket.coldCacheCount += src.coldCacheCount ?? 0;
      item.convIds.add(conv.id);
      if (conv.mtimeMs >= item.lastUsedMs) {
        item.lastUsedMs = conv.mtimeMs;
        item.lastUsedAt = conv.updatedAt;
      }
      grandTotalTokens += tokens;
    }
  }

  return Array.from(agg.entries())
    .map(([model, item]) => {
      const { bucket, convIds, lastUsedAt } = item;
      return {
        model,
        totalTokens: bucket.totalTokens,
        totalInput: bucket.totalInput,
        totalCacheRead: bucket.totalCacheRead,
        totalUncachedInput: bucket.totalUncachedInput,
        totalOutput: bucket.totalOutput,
        hitRate:
          bucket.totalInput > 0
            ? bucket.totalCacheRead / bucket.totalInput
            : 0,
        shareOfTotalTokens:
          grandTotalTokens > 0 ? bucket.totalTokens / grandTotalTokens : 0,
        stepCount: bucket.stepCount,
        coldCacheCount: bucket.coldCacheCount,
        conversationCount: convIds.size,
        lastUsedAt,
      };
    })
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.stepCount - a.stepCount ||
        a.model.localeCompare(b.model),
    );
}

function computeWindowHitRate(points: DailyTrendPoint[]): number | null {
  let totalInput = 0;
  let totalCacheRead = 0;
  for (const p of points) {
    totalInput += p.totalInput;
    totalCacheRead += p.totalCacheRead;
  }
  return totalInput > 0 ? totalCacheRead / totalInput : null;
}

export function listConversations(limit = 100): ConversationSummaryItem[] {
  const store = syncTranscripts();
  const all = Object.values(store.conversations).sort(
    (a, b) => b.mtimeMs - a.mtimeMs,
  );
  const capped = limit > 0 ? all.slice(0, limit) : all;
  return capped.map(toConversationSummaryItem);
}

export function getConversationStats(
  conversationId?: string,
  maxSteps = 40,
): CacheStatsResult {
  const brainDir = getBrainDir();
  const store = syncTranscripts();
  const allConvs = Object.values(store.conversations).sort(
    (a, b) => b.mtimeMs - a.mtimeMs,
  );
  const safeMaxSteps =
    typeof maxSteps === 'number' && Number.isFinite(maxSteps) && maxSteps > 0
      ? Math.min(200, Math.floor(maxSteps))
      : 40;

  const requestedId =
    typeof conversationId === 'string' ? conversationId.trim() : '';
  const autoFollow = requestedId.length === 0;

  let selected: PersistedConversation | undefined;
  if (!autoFollow) {
    selected = store.conversations[requestedId];
  }

  if (!selected) {
    selected =
      allConvs.find((item) => !item.deleted && item.stepCount > 0) ||
      allConvs.find((item) => !item.deleted) ||
      allConvs.find((item) => item.stepCount > 0) ||
      allConvs[0];
  }

  const dailyTrends = buildDailyTrends(allConvs, 90);
  const modelUsage = buildModelUsage(allConvs);
  const todaySummary = dailyTrends[dailyTrends.length - 1];
  const todayDate = todaySummary.date;

  const periodSummary: PeriodSummary = {
    last7dHitRate: computeWindowHitRate(dailyTrends.slice(-7)),
    last30dHitRate: computeWindowHitRate(dailyTrends.slice(-30)),
    last90dHitRate: computeWindowHitRate(dailyTrends),
  };

  let globalTotalInput = 0;
  let globalTotalCacheRead = 0;
  let globalTotalUncached = 0;
  let globalTotalOutput = 0;
  let globalTotalTokens = 0;
  let globalTotalSteps = 0;
  let activeConversations = 0;
  let deletedConversations = 0;

  for (const item of allConvs) {
    globalTotalInput += item.totalInput;
    globalTotalCacheRead += item.totalCacheRead;
    globalTotalUncached += item.totalUncachedInput;
    globalTotalOutput += item.totalOutput;
    globalTotalTokens += item.totalTokens ?? item.totalInput + item.totalOutput;
    globalTotalSteps += item.stepCount;
    if (item.deleted) {
      deletedConversations += 1;
    } else if (item.stepCount > 0) {
      activeConversations += 1;
    }
  }

  const conversations: ConversationSummaryItem[] = allConvs.map(
    toConversationSummaryItem,
  );

  const globalSummary: GlobalSummary = {
    totalConversations: allConvs.length,
    activeConversations,
    deletedConversations,
    totalTokens: globalTotalTokens,
    totalInput: globalTotalInput,
    totalCacheRead: globalTotalCacheRead,
    totalUncachedInput: globalTotalUncached,
    totalOutput: globalTotalOutput,
    totalSteps: globalTotalSteps,
    overallHitRate:
      globalTotalInput > 0 ? globalTotalCacheRead / globalTotalInput : 0,
  };

  const persistence: PersistenceInfo = {
    enabled: true,
    filePath: getHistoryFilePath(),
    persistedConversations: allConvs.length,
    deletedConversations,
  };

  if (!selected) {
    return {
      generatedAt: new Date().toISOString(),
      brainDir,
      todayDate,
      todaySummary,
      periodSummary,
      dailyTrends,
      modelUsage,
      autoFollow,
      selectedId: null,
      selectedTitle: 'No conversation logs found',
      summary: {
        totalTokens: 0,
        totalInput: 0,
        totalCacheRead: 0,
        totalUncachedInput: 0,
        totalOutput: 0,
        overallHitRate: 0,
        stepCount: 0,
        checkpointCount: 0,
        coldCacheCount: 0,
        model: 'unknown',
        updatedAt: new Date().toISOString(),
        deleted: false,
      },
      latestStep: null,
      recentSteps: [],
      conversations,
      globalSummary,
      persistence,
    };
  }

  let recentSteps = selected.recentSteps.slice(-safeMaxSteps);
  if (!selected.deleted && safeMaxSteps > selected.recentSteps.length) {
    const diskPath = path.join(
      brainDir,
      selected.id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    try {
      const stat = fs.statSync(diskPath);
      if (stat.isFile()) {
        const fullParsed = parseTranscriptFile(
          selected.id,
          diskPath,
          stat.mtimeMs,
          stat.size,
        );
        if (fullParsed) {
          recentSteps = fullParsed.steps.slice(-safeMaxSteps);
        }
      }
    } catch {
      // fallback to persisted recentSteps
    }
  }

  const latestStep =
    recentSteps.length > 0 ? recentSteps[recentSteps.length - 1] : null;

  return {
    generatedAt: new Date().toISOString(),
    brainDir,
    todayDate,
    todaySummary,
    periodSummary,
    dailyTrends,
    modelUsage,
    autoFollow,
    selectedId: selected.id,
    selectedTitle: selected.title,
    summary: {
      totalTokens:
        selected.totalTokens ?? selected.totalInput + selected.totalOutput,
      totalInput: selected.totalInput,
      totalCacheRead: selected.totalCacheRead,
      totalUncachedInput: selected.totalUncachedInput,
      totalOutput: selected.totalOutput,
      overallHitRate: selected.overallHitRate,
      stepCount: selected.stepCount,
      checkpointCount: selected.checkpointCount,
      coldCacheCount: selected.coldCacheCount,
      model: selected.model,
      updatedAt: selected.updatedAt,
      deleted: selected.deleted,
      deletedAt: selected.deletedAt,
    },
    latestStep,
    recentSteps,
    conversations,
    globalSummary,
    persistence,
  };
}
