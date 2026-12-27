import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getLocalDeviceIdentity,
  getSyncStatus,
  loadRemoteCache,
  triggerHubSync,
} from './sync-client.js';
import {
  isNewerConversation,
  normalizeModelName,
  type DailyBucket,
  type DeviceInfo,
  type ModelUsageBucket,
  type PersistedConversation,
  type StepMetric,
  type SyncStatus,
} from './sync-types.js';

export { normalizeModelName };

export type {
  DailyBucket,
  DeviceInfo,
  ModelUsageBucket,
  PersistedConversation,
  StepMetric,
  SyncStatus,
};

export interface ModelUsageSummary {
  model: string;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  hitRate: number | null;
  shareOfTotalTokens: number;
  stepCount: number;
  coldCacheCount: number;
  conversationCount: number;
  lastUsedAt: string;
}

export interface PersistedStore {
  version: 2;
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
  deviceId?: string;
  deviceName?: string;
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
  deviceId?: string;
  deviceName?: string;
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

export interface HourlyTrendPoint {
  date: string;
  hourKey: string;
  label: string;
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

export interface WeeklyTrendPoint {
  startDate: string;
  endDate: string;
  label: string;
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
  brainDirs?: string[];
  timezone: string;
  todayDate: string;
  todaySummary: DailyTrendPoint;
  periodSummary: PeriodSummary;
  dailyTrends: DailyTrendPoint[];
  last24hTrends: HourlyTrendPoint[];
  todayHourlyTrends: HourlyTrendPoint[];
  weeklyTrends: WeeklyTrendPoint[];
  modelUsage: ModelUsageSummary[];
  autoFollow: boolean;
  requestedNotFound: boolean;
  selectedId: string | null;
  selectedTitle: string;
  summary: ConversationSummaryDetail;
  latestStep: StepMetric | null;
  recentSteps: StepMetric[];
  conversations: ConversationSummaryItem[];
  globalSummary: GlobalSummary;
  persistence: PersistenceInfo;
  devices?: DeviceInfo[];
  selectedDeviceId?: string;
  sync?: SyncStatus;
}

interface ParsedTranscript {
  id: string;
  title: string;
  updatedAt: string;
  localDate: string;
  mtimeMs: number;
  size: number;
  model: string;
  stepCount: number;
  steps: StepMetric[];
  daily: Record<string, DailyBucket>;
  hourly: Record<string, DailyBucket>;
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

interface PeriodTrendAccumulator {
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  stepCount: number;
  coldCacheCount: number;
  models: Record<string, ModelUsageBucket>;
}

const PERSISTED_STEPS_CAP = 200;
const DEFAULT_MAX_STEPS = 40;
const MAX_STEPS_LIMIT = 200;
const DELETED_PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const HOURLY_RETENTION_HOURS = 48;
const DAILY_RETENTION_DAYS = 120;
const DEFAULT_DAILY_TREND_DAYS = 105;
const WEEKLY_BUCKET_DAYS = 7;
const WEEKLY_TREND_WEEKS = 15;
const MAX_WATCHED_CONVERSATIONS = 5;
const SYNC_DEBOUNCE_MS = 2_000;
const FALLBACK_SYNC_INTERVAL_MS = 15_000;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 250;
const PARSED_STEPS_CACHE_LIMIT = 16;

let customDataDir: string | null = null;
let cachedStore: PersistedStore | null = null;
let loadedStorePath = '';
let lastStoreMtimeMs = 0;
let lastStoreSize = -1;
let storeReadOnlyFutureVersion = false;

const parsedStepsCache = new Map<
  string,
  { mtimeMs: number; size: number; steps: StepMetric[] }
>();

const convBrainDirMap = new Map<string, string>();

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathsEqual(a: string, b: string): boolean {
  return normalizePathKey(a) === normalizePathKey(b);
}

function getDefaultDesktopDataDir(): string {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'cache-monitor',
  );
}

function getDefaultCliDataDir(): string {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'plugin_data',
    'cache-monitor',
  );
}

function hasExistingStoreOrHub(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'hub.json')) ||
    fs.existsSync(path.join(dir, 'history.json'))
  );
}

function resolveCanonicalDataDir(rawDir: string): string {
  const resolved = path.resolve(rawDir);
  if (process.env.CACHE_MONITOR_DISABLE_UNIFIED_DATA_DIR === '1') {
    return resolved;
  }
  if (!pathsEqual(resolved, getDefaultCliDataDir())) {
    return resolved;
  }
  const desktopDataDir = getDefaultDesktopDataDir();
  if (fs.existsSync(desktopDataDir) || !hasExistingStoreOrHub(resolved)) {
    return desktopDataDir;
  }
  return resolved;
}

export function setDataDir(dir: string): void {
  const trimmed = dir.trim();
  if (!trimmed) return;
  const resolved = resolveCanonicalDataDir(trimmed);
  if (customDataDir !== resolved) {
    customDataDir = resolved;
    cachedStore = null;
    loadedStorePath = '';
    lastStoreMtimeMs = 0;
    lastStoreSize = -1;
    storeReadOnlyFutureVersion = false;
  }
}

export function getDataDir(): string {
  if (customDataDir) {
    return customDataDir;
  }
  if (process.env.CACHE_MONITOR_DATA_DIR?.trim()) {
    return resolveCanonicalDataDir(process.env.CACHE_MONITOR_DATA_DIR.trim());
  }
  return getDefaultDesktopDataDir();
}

export function getHistoryFilePath(): string {
  return path.join(getDataDir(), 'history.json');
}

export function getBrainDirs(): string[] {
  const rawEnv = process.env.AGY_BRAIN_DIR?.trim();
  const candidates = rawEnv
    ? rawEnv
        .split(path.delimiter)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0)
        .map((segment) => path.resolve(segment))
    : [
        path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
        path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      ];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of candidates) {
    const key = normalizePathKey(dir);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(dir);
    }
  }
  return result.length > 0
    ? result
    : [path.join(os.homedir(), '.gemini', 'antigravity', 'brain')];
}

export function getBrainDir(): string {
  return getBrainDirs()[0];
}

function findTranscriptPath(
  convId: string,
  brainDirs: string[],
): { filePath: string; stat: fs.Stats; brainDir: string } | null {
  const preferred = convBrainDirMap.get(convId);
  const orderedDirs: string[] = [];
  if (preferred && brainDirs.some((d) => pathsEqual(d, preferred))) {
    orderedDirs.push(preferred);
  }
  for (const dir of brainDirs) {
    if (!preferred || !pathsEqual(dir, preferred)) {
      orderedDirs.push(dir);
    }
  }

  let best: { filePath: string; stat: fs.Stats; brainDir: string } | null = null;
  for (const dir of orderedDirs) {
    const filePath = path.join(
      dir,
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      if (
        !best ||
        stat.mtimeMs > best.stat.mtimeMs ||
        (stat.mtimeMs === best.stat.mtimeMs && stat.size > best.stat.size)
      ) {
        best = { filePath, stat, brainDir: dir };
      }
    } catch {
      // ignore missing/unreadable candidate
    }
  }
  return best;
}

const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const FALLBACK_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function safeNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

export function getTimeZone(): string {
  const configured = process.env.AGY_TIMEZONE?.trim();
  return configured ? configured : DEFAULT_TIME_ZONE;
}

let cachedTimeZoneName: string | undefined;
let cachedTimeZoneFormatter: Intl.DateTimeFormat | null | undefined;
const warnedInvalidTimeZones = new Set<string>();

function getTimeZoneFormatter(): Intl.DateTimeFormat | null {
  const tz = getTimeZone();
  if (cachedTimeZoneName === tz && cachedTimeZoneFormatter !== undefined) {
    return cachedTimeZoneFormatter;
  }
  cachedTimeZoneName = tz;
  try {
    cachedTimeZoneFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    // Invalid AGY_TIMEZONE: fall back to a fixed UTC+8 offset below.
    if (!warnedInvalidTimeZones.has(tz)) {
      warnedInvalidTimeZones.add(tz);
      console.warn(
        `Invalid AGY_TIMEZONE "${tz}"; falling back to fixed UTC+8 offset.`,
      );
    }
    cachedTimeZoneFormatter = null;
  }
  return cachedTimeZoneFormatter;
}

interface TimeZoneParts {
  dateKey: string;
  hour: string;
  minute: string;
}

function getFixedOffsetParts(ms: number): TimeZoneParts {
  const shifted = new Date(ms + FALLBACK_TZ_OFFSET_MS);
  return {
    dateKey: `${shifted.getUTCFullYear()}-${pad2(
      shifted.getUTCMonth() + 1,
    )}-${pad2(shifted.getUTCDate())}`,
    hour: pad2(shifted.getUTCHours()),
    minute: pad2(shifted.getUTCMinutes()),
  };
}

function getTzParts(ms: number): TimeZoneParts {
  const formatter = getTimeZoneFormatter();
  if (formatter) {
    const parts = formatter.formatToParts(new Date(ms));
    const get = (type: string) =>
      parts.find((part) => part.type === type)?.value ?? '';
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const hour = get('hour');
    const minute = get('minute');
    if (year && month && day && hour && minute) {
      return { dateKey: `${year}-${month}-${day}`, hour, minute };
    }
  }
  return getFixedOffsetParts(ms);
}

function getTimeZoneOffsetMs(ms: number): number {
  const { dateKey, hour, minute } = getTzParts(ms);
  const wallAsUtc = Date.UTC(
    Number(dateKey.slice(0, 4)),
    Number(dateKey.slice(5, 7)) - 1,
    Number(dateKey.slice(8, 10)),
    Number(hour),
    Number(minute),
  );
  return wallAsUtc - Math.floor(ms / MS_PER_MINUTE) * MS_PER_MINUTE;
}

function getNoonAnchorMs(nowMs: number): number {
  const offsetMs = getTimeZoneOffsetMs(nowMs);
  const wallMs = nowMs + offsetMs;
  const wallMidnightMs = Math.floor(wallMs / MS_PER_DAY) * MS_PER_DAY;
  return wallMidnightMs + 12 * MS_PER_HOUR - offsetMs;
}

// Note: hour keys represent local wall-clock hours (YYYY-MM-DDTHH) mapped linearly
// onto UTC milliseconds for rolling 24h / 48h arithmetic. Non-DST zones such as
// Asia/Shanghai are exact; DST spring/fall transitions map wall-clock hours directly.
function hourKeyToUtcMs(hourKey: string): number {
  return Date.UTC(
    Number(hourKey.slice(0, 4)),
    Number(hourKey.slice(5, 7)) - 1,
    Number(hourKey.slice(8, 10)),
    Number(hourKey.slice(11, 13)),
  );
}

function utcMsToHourKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(
    d.getUTCDate(),
  )}T${pad2(d.getUTCHours())}`;
}

function dateKeyToUtcMs(dateKey: string): number {
  return Date.UTC(
    Number(dateKey.slice(0, 4)),
    Number(dateKey.slice(5, 7)) - 1,
    Number(dateKey.slice(8, 10)),
  );
}

function utcMsToDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(
    d.getUTCDate(),
  )}`;
}

function mondayOffsetOf(dateKey: string): number {
  return (new Date(dateKeyToUtcMs(dateKey)).getUTCDay() + 6) % 7;
}

function formatLocalDate(date: Date): string {
  return getTzParts(date.getTime()).dateKey;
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

export function toLocalHourKey(isoOrMs: string | number): string {
  const d =
    typeof isoOrMs === 'number'
      ? new Date(isoOrMs)
      : isoOrMs
        ? new Date(isoOrMs)
        : new Date(NaN);
  if (Number.isNaN(d.getTime())) {
    return toLocalHourKey(Date.now());
  }
  const { dateKey, hour } = getTzParts(d.getTime());
  return `${dateKey}T${hour}`;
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

function normalizeModelBucket(src?: Partial<ModelUsageBucket>): ModelUsageBucket {
  const totalInput = safeNonNegative(src?.totalInput);
  const totalOutput = safeNonNegative(src?.totalOutput);
  const totalTokens =
    typeof src?.totalTokens === 'number' && Number.isFinite(src.totalTokens)
      ? Math.max(0, src.totalTokens)
      : totalInput + totalOutput;
  return {
    totalTokens,
    totalInput,
    totalCacheRead: safeNonNegative(src?.totalCacheRead),
    totalUncachedInput: safeNonNegative(src?.totalUncachedInput),
    totalOutput,
    stepCount: safeNonNegative(src?.stepCount),
    coldCacheCount: safeNonNegative(src?.coldCacheCount),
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
  const key = normalizeModelName(model);
  let target = targetMap[key];
  if (!target) {
    target = createEmptyModelBucket();
    targetMap[key] = target;
  }
  const normalized = normalizeModelBucket(src);
  target.totalInput += normalized.totalInput;
  target.totalCacheRead += normalized.totalCacheRead;
  target.totalUncachedInput += normalized.totalUncachedInput;
  target.totalOutput += normalized.totalOutput;
  target.totalTokens += normalized.totalTokens;
  target.stepCount += normalized.stepCount;
  target.coldCacheCount += normalized.coldCacheCount;
}

function getBucketModelEntries(
  bucket: DailyBucket,
  fallbackModel: string,
): Array<[string, Partial<ModelUsageBucket>]> {
  if (bucket.byModel && Object.keys(bucket.byModel).length > 0) {
    return Object.entries(bucket.byModel);
  }
  if (bucket.stepCount > 0 || bucket.totalInput > 0 || bucket.totalOutput > 0) {
    return [[fallbackModel || 'unknown', bucket]];
  }
  return [];
}

function getConversationModelEntries(
  conv: PersistedConversation,
): Array<[string, Partial<ModelUsageBucket>]> {
  if (conv.byModel && Object.keys(conv.byModel).length > 0) {
    return Object.entries(conv.byModel);
  }
  if (conv.stepCount > 0 || conv.totalInput > 0 || conv.totalOutput > 0) {
    return [
      [
        conv.model || 'unknown',
        {
          totalTokens: conv.totalTokens ?? conv.totalInput + conv.totalOutput,
          totalInput: conv.totalInput,
          totalCacheRead: conv.totalCacheRead,
          totalUncachedInput: conv.totalUncachedInput,
          totalOutput: conv.totalOutput,
          stepCount: conv.stepCount,
          coldCacheCount: conv.coldCacheCount,
        },
      ],
    ];
  }
  return [];
}

function foldBucketIntoPeriod(
  target: PeriodTrendAccumulator,
  convIds: Set<string>,
  convId: string,
  fallbackModel: string,
  bucket: DailyBucket,
): void {
  const input = safeNonNegative(bucket.totalInput);
  const output = safeNonNegative(bucket.totalOutput);
  target.totalInput += input;
  target.totalCacheRead += safeNonNegative(bucket.totalCacheRead);
  target.totalUncachedInput += safeNonNegative(bucket.totalUncachedInput);
  target.totalOutput += output;
  target.totalTokens +=
    typeof bucket.totalTokens === 'number' && Number.isFinite(bucket.totalTokens)
      ? Math.max(0, bucket.totalTokens)
      : input + output;
  target.stepCount += safeNonNegative(bucket.stepCount);
  target.coldCacheCount += safeNonNegative(bucket.coldCacheCount);
  if (bucket.stepCount > 0) {
    convIds.add(convId);
  }
  for (const [modelName, mBucket] of getBucketModelEntries(
    bucket,
    fallbackModel,
  )) {
    mergeModelBucket(target.models, modelName, mBucket);
  }
}

function addStepToBucket(
  map: Record<string, DailyBucket>,
  key: string,
  model: string,
  totalInput: number,
  cacheRead: number,
  uncachedInput: number,
  outputTokens: number,
  isColdStart: boolean,
): void {
  let bucket = map[key];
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
    map[key] = bucket;
  }
  bucket.totalInput += totalInput;
  bucket.totalCacheRead += cacheRead;
  bucket.totalUncachedInput += uncachedInput;
  bucket.totalOutput += outputTokens;
  bucket.totalTokens = (bucket.totalTokens ?? 0) + totalInput + outputTokens;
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
}

function parseTranscriptFile(
  id: string,
  filePath: string,
  mtimeMs: number,
  size: number,
  keepStepsCap = PERSISTED_STEPS_CAP,
): ParsedTranscript | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }

  let title = '';
  let lastModel = '';
  let lastCreatedAt = '';
  let checkpointCount = 0;
  let coldCacheCount = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let stepCount = 0;
  let malformedMiddleLines = 0;
  const steps: StepMetric[] = [];
  const daily: Record<string, DailyBucket> = {};
  const hourly: Record<string, DailyBucket> = {};
  const byModel: Record<string, ModelUsageBucket> = {};

  const fallbackDate = toLocalDateKey(mtimeMs);
  const fallbackHour = toLocalHourKey(mtimeMs);
  const lines = raw.split(/\r?\n/);

  let lastNonEmptyIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim()) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      const parsedJson = JSON.parse(trimmed);
      if (!parsedJson || typeof parsedJson !== 'object') {
        if (lineIdx !== lastNonEmptyIdx) malformedMiddleLines += 1;
        continue;
      }
      entry = parsedJson as Record<string, unknown>;
    } catch {
      // Ignore partially written trailing line; count mid-file corruption
      if (lineIdx !== lastNonEmptyIdx) {
        malformedMiddleLines += 1;
      }
      continue;
    }

    const type = typeof entry.type === 'string' ? entry.type : '';
    const rawCreatedAt =
      typeof entry.created_at === 'string' ? entry.created_at.trim() : '';
    const parsedCreatedMs = rawCreatedAt ? Date.parse(rawCreatedAt) : NaN;
    const hasValidCreatedAt = Number.isFinite(parsedCreatedMs);
    const createdAt = hasValidCreatedAt ? rawCreatedAt : '';
    if (hasValidCreatedAt) {
      lastCreatedAt = rawCreatedAt;
    }

    if (!title && type === 'USER_INPUT') {
      title = extractTitle(entry.content, id);
    }

    // Count type-based events before the token guard so token-less CHECKPOINT lines are counted
    if (type === 'CHECKPOINT') {
      checkpointCount += 1;
    }

    const hasInput =
      typeof entry.input_tokens === 'number' &&
      Number.isFinite(entry.input_tokens);
    const hasCacheRead =
      typeof entry.cache_read_tokens === 'number' &&
      Number.isFinite(entry.cache_read_tokens);
    if (!hasInput && !hasCacheRead) {
      continue;
    }

    const uncachedInput = hasInput
      ? Math.max(0, entry.input_tokens as number)
      : 0;
    const cacheRead = hasCacheRead
      ? Math.max(0, entry.cache_read_tokens as number)
      : 0;
    const outputTokens = safeNonNegative(entry.output_tokens);
    const totalInput = uncachedInput + cacheRead;
    const hitRate = totalInput > 0 ? cacheRead / totalInput : null;

    const model =
      typeof entry.model === 'string' && entry.model
        ? entry.model
        : lastModel || 'unknown';
    if (typeof entry.model === 'string' && entry.model) {
      lastModel = entry.model;
    }

    const isColdStart = stepCount > 0 && cacheRead === 0 && uncachedInput > 0;
    if (isColdStart) {
      coldCacheCount += 1;
    }

    totalUncachedInput += uncachedInput;
    totalCacheRead += cacheRead;
    totalOutput += outputTokens;

    const localDate = hasValidCreatedAt
      ? toLocalDateKey(parsedCreatedMs)
      : fallbackDate;
    const localHour = hasValidCreatedAt
      ? toLocalHourKey(parsedCreatedMs)
      : fallbackHour;

    addStepToBucket(
      daily,
      localDate,
      model,
      totalInput,
      cacheRead,
      uncachedInput,
      outputTokens,
      isColdStart,
    );
    addStepToBucket(
      hourly,
      localHour,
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

    const stepMetric: StepMetric = {
      stepIndex:
        typeof entry.step_index === 'number' &&
        Number.isFinite(entry.step_index)
          ? entry.step_index
          : stepCount,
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
    };

    stepCount += 1;
    steps.push(stepMetric);
    if (steps.length > keepStepsCap * 2) {
      steps.splice(0, steps.length - keepStepsCap);
    }
  }

  if (malformedMiddleLines > 0) {
    console.warn(
      `Skipped ${malformedMiddleLines} malformed JSONL line(s) in transcript ${id}.`,
    );
  }

  const trimmedSteps =
    steps.length > keepStepsCap ? steps.slice(-keepStepsCap) : steps;
  const totalInput = totalUncachedInput + totalCacheRead;
  const totalTokens = totalInput + totalOutput;
  const overallHitRate = totalInput > 0 ? totalCacheRead / totalInput : 0;
  const latestStep =
    trimmedSteps.length > 0 ? trimmedSteps[trimmedSteps.length - 1] : null;
  const updatedAt = lastCreatedAt || new Date(mtimeMs).toISOString();

  return {
    id,
    title: title || id.slice(0, 8),
    updatedAt,
    localDate: toLocalDateKey(updatedAt),
    mtimeMs,
    size,
    model: lastModel || 'unknown',
    stepCount,
    steps: trimmedSteps,
    daily,
    hourly,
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
    version: 2,
    updatedAt: new Date().toISOString(),
    conversations: {},
  };
}

function normalizeModelBucketMap(
  rawMap: Record<string, Partial<ModelUsageBucket>>,
): Record<string, ModelUsageBucket> {
  const normalized: Record<string, ModelUsageBucket> = {};
  for (const [modelName, bucket] of Object.entries(rawMap)) {
    normalized[modelName || 'unknown'] = normalizeModelBucket(bucket);
  }
  return normalized;
}

function normalizeDailyBucketMap(
  rawMap: Record<string, DailyBucket> | undefined,
  fallbackModel: string,
): Record<string, DailyBucket> {
  const result: Record<string, DailyBucket> = {};
  for (const [key, bucket] of Object.entries(rawMap ?? {})) {
    const bInput = safeNonNegative(bucket.totalInput);
    const bOutput = safeNonNegative(bucket.totalOutput);
    const bTokens =
      typeof bucket.totalTokens === 'number' &&
      Number.isFinite(bucket.totalTokens)
        ? Math.max(0, bucket.totalTokens)
        : bInput + bOutput;
    const bCacheRead = safeNonNegative(bucket.totalCacheRead);
    const bUncached = safeNonNegative(bucket.totalUncachedInput);
    const bSteps = safeNonNegative(bucket.stepCount);
    const bCold = safeNonNegative(bucket.coldCacheCount);
    result[key] = {
      totalTokens: bTokens,
      totalInput: bInput,
      totalCacheRead: bCacheRead,
      totalUncachedInput: bUncached,
      totalOutput: bOutput,
      stepCount: bSteps,
      coldCacheCount: bCold,
      byModel:
        bucket.byModel && Object.keys(bucket.byModel).length > 0
          ? normalizeModelBucketMap(bucket.byModel)
          : {
              [fallbackModel]: {
                totalTokens: bTokens,
                totalInput: bInput,
                totalCacheRead: bCacheRead,
                totalUncachedInput: bUncached,
                totalOutput: bOutput,
                stepCount: bSteps,
                coldCacheCount: bCold,
              },
            },
    };
  }
  return result;
}

function migrateV1Conversation(
  conv: PersistedConversation,
): PersistedConversation {
  const totalInput = safeNonNegative(conv.totalInput);
  const totalOutput = safeNonNegative(conv.totalOutput);
  const totalTokens =
    typeof conv.totalTokens === 'number' && Number.isFinite(conv.totalTokens)
      ? Math.max(0, conv.totalTokens)
      : totalInput + totalOutput;
  const totalCacheRead = safeNonNegative(conv.totalCacheRead);
  const totalUncachedInput = safeNonNegative(conv.totalUncachedInput);
  const stepCount = safeNonNegative(conv.stepCount);
  const coldCacheCount = safeNonNegative(conv.coldCacheCount);
  const modelKey = conv.model || 'unknown';

  const byModel: Record<string, ModelUsageBucket> =
    conv.byModel && Object.keys(conv.byModel).length > 0
      ? normalizeModelBucketMap(conv.byModel)
      : {
          [modelKey]: {
            totalTokens,
            totalInput,
            totalCacheRead,
            totalUncachedInput,
            totalOutput,
            stepCount,
            coldCacheCount,
          },
        };

  const recentSteps = Array.isArray(conv.recentSteps) ? conv.recentSteps : [];
  const daily = normalizeDailyBucketMap(conv.daily, modelKey);
  let hourly = normalizeDailyBucketMap(conv.hourly, modelKey);

  if (Object.keys(hourly).length === 0 && (recentSteps.length > 0 || Object.keys(daily).length > 0)) {
    const nowMs = Date.now();
    const cutoffMs = nowMs - HOURLY_RETENTION_HOURS * MS_PER_HOUR;
    const fallbackHour = toLocalHourKey(conv.updatedAt || conv.mtimeMs || nowMs);
    const stepHourTotals = new Map<string, { input: number; output: number; cacheRead: number; uncached: number; steps: number; cold: number }>();

    for (const step of recentSteps) {
      const ms = Date.parse(step.createdAt);
      if (Number.isFinite(ms) && ms < cutoffMs) continue;
      const hk = Number.isFinite(ms) ? toLocalHourKey(ms) : fallbackHour;
      const dk = hk.slice(0, 10);
      const stepModel = step.model || modelKey;
      const sInput = safeNonNegative(step.totalInput);
      const sCache = safeNonNegative(step.cacheRead);
      const sUncached = safeNonNegative(step.uncachedInput);
      const sOut = safeNonNegative(step.outputTokens);
      const sCold = step.isColdStart ? 1 : 0;
      addStepToBucket(hourly, hk, stepModel, sInput, sCache, sUncached, sOut, Boolean(step.isColdStart));

      const cur = stepHourTotals.get(dk) ?? { input: 0, output: 0, cacheRead: 0, uncached: 0, steps: 0, cold: 0 };
      cur.input += sInput;
      cur.output += sOut;
      cur.cacheRead += sCache;
      cur.uncached += sUncached;
      cur.steps += 1;
      cur.cold += sCold;
      stepHourTotals.set(dk, cur);
    }

    for (const [dk, dBucket] of Object.entries(daily)) {
      const dateMs = Date.parse(`${dk}T23:59:59+08:00`);
      if (Number.isFinite(dateMs) && dateMs < cutoffMs) continue;
      const covered = stepHourTotals.get(dk) ?? { input: 0, output: 0, cacheRead: 0, uncached: 0, steps: 0, cold: 0 };
      const remUncached = Math.max(0, dBucket.totalUncachedInput - covered.uncached);
      const remCache = Math.max(0, dBucket.totalCacheRead - covered.cacheRead);
      const remOut = Math.max(0, dBucket.totalOutput - covered.output);
      const remCold = Math.max(0, dBucket.coldCacheCount - covered.cold);
      const remSteps = Math.max(0, dBucket.stepCount - covered.steps);
      if (remUncached + remCache + remOut > 0) {
        const firstStepForDay = recentSteps.find((s) => {
          const sms = Date.parse(s.createdAt);
          return (Number.isFinite(sms) ? toLocalHourKey(sms) : fallbackHour).startsWith(dk);
        });
        const targetHour = firstStepForDay
          ? toLocalHourKey(firstStepForDay.createdAt)
          : fallbackHour.startsWith(dk)
            ? fallbackHour
            : `${dk}T12`;
        if (!hourly[targetHour]) {
          hourly[targetHour] = {
            totalTokens: 0,
            totalInput: 0,
            totalCacheRead: 0,
            totalUncachedInput: 0,
            totalOutput: 0,
            stepCount: 0,
            coldCacheCount: 0,
            byModel: {},
          };
        }
        const b = hourly[targetHour];
        b.totalUncachedInput += remUncached;
        b.totalCacheRead += remCache;
        b.totalInput += remUncached + remCache;
        b.totalOutput += remOut;
        b.totalTokens = (b.totalTokens ?? 0) + remUncached + remCache + remOut;
        b.stepCount += remSteps;
        b.coldCacheCount += remCold;
        if (!b.byModel) b.byModel = {};
        const mb = b.byModel[modelKey] ?? { totalTokens: 0, totalInput: 0, totalCacheRead: 0, totalUncachedInput: 0, totalOutput: 0, stepCount: 0, coldCacheCount: 0 };
        mb.totalUncachedInput += remUncached;
        mb.totalCacheRead += remCache;
        mb.totalInput += remUncached + remCache;
        mb.totalOutput += remOut;
        mb.totalTokens += remUncached + remCache + remOut;
        mb.stepCount += remSteps;
        mb.coldCacheCount += remCold;
        b.byModel[modelKey] = mb;
      }
    }
    hourly = normalizeDailyBucketMap(hourly, modelKey);
  }

  return {
    ...conv,
    totalTokens,
    totalInput,
    totalCacheRead,
    totalUncachedInput,
    totalOutput,
    stepCount,
    coldCacheCount,
    checkpointCount: safeNonNegative(conv.checkpointCount),
    overallHitRate:
      typeof conv.overallHitRate === 'number' &&
      Number.isFinite(conv.overallHitRate)
        ? conv.overallHitRate
        : totalInput > 0
          ? totalCacheRead / totalInput
          : 0,
    hourly,
    byModel,
    daily,
    recentSteps,
  };
}

function sleepSync(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // brief fallback spin
    }
  }
}

function acquireStoreLock(historyPath: string): (() => void) | null {
  const dir = path.dirname(historyPath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${historyPath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, ts: Date.now() }),
          'utf8',
        );
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore unlock errors
        }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        return null;
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      sleepSync(10);
    }
  }
}

function readStoreFromDisk(
  historyPath: string,
): {
  store: PersistedStore | null;
  version: number | null;
  mtimeMs: number;
  size: number;
  exists: boolean;
} {
  let st: fs.Stats;
  try {
    st = fs.statSync(historyPath);
    if (!st.isFile()) {
      return { store: null, version: null, mtimeMs: 0, size: -1, exists: false };
    }
  } catch {
    return { store: null, version: null, mtimeMs: 0, size: -1, exists: false };
  }

  const raw = fs.readFileSync(historyPath, 'utf8');
  const parsed = JSON.parse(raw) as {
    version?: unknown;
    updatedAt?: unknown;
    conversations?: unknown;
  } | null;
  const version: number | null =
    parsed && typeof parsed.version === 'number' ? parsed.version : null;

  if (version !== null && version > 2) {
    return {
      store: null,
      version,
      mtimeMs: st.mtimeMs,
      size: st.size,
      exists: true,
    };
  }

  if (
    parsed &&
    (version === 2 || version === 1) &&
    parsed.conversations &&
    typeof parsed.conversations === 'object'
  ) {
    const conversations = parsed.conversations as Record<
      string,
      PersistedConversation
    >;
    if (version === 1) {
      const migrated: Record<string, PersistedConversation> = {};
      for (const [id, conv] of Object.entries(conversations)) {
        migrated[id] = migrateV1Conversation(conv);
      }
      return {
        store: {
          version: 2,
          updatedAt:
            typeof parsed.updatedAt === 'string'
              ? parsed.updatedAt
              : new Date().toISOString(),
          conversations: migrated,
        },
        version: 1,
        mtimeMs: st.mtimeMs,
        size: st.size,
        exists: true,
      };
    }

    return {
      store: {
        version: 2,
        updatedAt:
          typeof parsed.updatedAt === 'string'
            ? parsed.updatedAt
            : new Date().toISOString(),
        conversations,
      },
      version: 2,
      mtimeMs: st.mtimeMs,
      size: st.size,
      exists: true,
    };
  }

  throw new Error(
    `Invalid or outdated history store format (version: ${
      version ?? 'unknown'
    }, expected 1 or 2); transcripts will be rebuilt`,
  );
}

function loadStore(): PersistedStore {
  const historyPath = getHistoryFilePath();
  let fileMtimeMs = 0;
  let fileSize = -1;
  let fileExists = false;
  try {
    const st = fs.statSync(historyPath);
    if (st.isFile()) {
      fileExists = true;
      fileMtimeMs = st.mtimeMs;
      fileSize = st.size;
    }
  } catch {
    fileExists = false;
  }

  if (
    cachedStore &&
    loadedStorePath === historyPath &&
    (!fileExists ||
      (fileMtimeMs === lastStoreMtimeMs && fileSize === lastStoreSize))
  ) {
    return cachedStore;
  }

  loadedStorePath = historyPath;
  if (!fileExists) {
    lastStoreMtimeMs = 0;
    lastStoreSize = -1;
    storeReadOnlyFutureVersion = false;
    cachedStore = createEmptyStore();
    return cachedStore;
  }

  try {
    const res = readStoreFromDisk(historyPath);
    if (res.version !== null && res.version > 2) {
      console.warn(
        `History store ${historyPath} has newer schema version ${res.version} (supported: <= 2); leaving file untouched and using in-memory store.`,
      );
      storeReadOnlyFutureVersion = true;
      lastStoreMtimeMs = res.mtimeMs;
      lastStoreSize = res.size;
      cachedStore = createEmptyStore();
      return cachedStore;
    }

    storeReadOnlyFutureVersion = false;
    cachedStore = res.store ?? createEmptyStore();
    lastStoreMtimeMs = res.mtimeMs;
    lastStoreSize = res.size;

    if (res.version === 1) {
      const release = acquireStoreLock(historyPath);
      try {
        saveStoreAtomic(cachedStore);
      } catch (err) {
        console.warn('Failed to persist migrated v2 history store:', err);
      } finally {
        release?.();
      }
    }
    return cachedStore;
  } catch (err) {
    const backupPath = `${historyPath}.corrupted.${Date.now()}`;
    try {
      fs.renameSync(historyPath, backupPath);
      console.error(
        `Backed up corrupted cache-monitor history to ${backupPath}:`,
        err,
      );
      lastStoreMtimeMs = 0;
      lastStoreSize = -1;
    } catch {
      // Avoid repeating read + error log every poll when backup rename fails
      lastStoreMtimeMs = fileMtimeMs;
      lastStoreSize = fileSize;
    }
    storeReadOnlyFutureVersion = false;
    cachedStore = createEmptyStore();
    return cachedStore;
  }
}

function saveStoreAtomic(store: PersistedStore): void {
  const historyPath = getHistoryFilePath();
  const dir = path.dirname(historyPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${historyPath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify(store);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let renamed = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmpPath, historyPath);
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

    try {
      const st = fs.statSync(historyPath);
      lastStoreMtimeMs = st.mtimeMs;
      lastStoreSize = st.size;
    } catch {
      // ignore stat error
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore tmp cleanup error
    }
  }
}

function mergeConcurrentDiskStore(
  localStore: PersistedStore,
  diskStore: PersistedStore,
  locallyTouchedIds: Set<string>,
): void {
  for (const [id, diskConv] of Object.entries(diskStore.conversations)) {
    if (locallyTouchedIds.has(id)) continue;
    const localConv = localStore.conversations[id];
    if (!localConv) {
      localStore.conversations[id] = diskConv;
      continue;
    }
    if (
      diskConv.mtimeMs > localConv.mtimeMs ||
      (diskConv.mtimeMs === localConv.mtimeMs &&
        diskConv.deleted &&
        !localConv.deleted)
    ) {
      localStore.conversations[id] = diskConv;
    }
  }
}

function pruneOldDeletedSteps(store: PersistedStore, nowMs: number): boolean {
  let changed = false;
  for (const [id, conv] of Object.entries(store.conversations)) {
    if (!conv.deleted || nowMs - conv.mtimeMs <= DELETED_PRUNE_AGE_MS) {
      continue;
    }
    const tokens = conv.totalTokens ?? conv.totalInput + conv.totalOutput;
    if (conv.stepCount === 0 && tokens === 0) {
      delete store.conversations[id];
      changed = true;
    } else if (conv.recentSteps.length > 0) {
      conv.recentSteps = [];
      changed = true;
    }
  }
  return changed;
}

function pruneHourlyBuckets(store: PersistedStore, nowMs: number): boolean {
  const currentHourMs = hourKeyToUtcMs(toLocalHourKey(nowMs));
  const cutoffKey = utcMsToHourKey(
    currentHourMs - (HOURLY_RETENTION_HOURS - 1) * MS_PER_HOUR,
  );
  let changed = false;
  for (const conv of Object.values(store.conversations)) {
    const hourly = conv.hourly;
    if (!hourly) continue;
    const keys = Object.keys(hourly);
    if (keys.length === 0) continue;
    const keptKeys = keys.filter((key) => key >= cutoffKey);
    if (keptKeys.length === keys.length) continue;
    const pruned: Record<string, DailyBucket> = {};
    for (const key of keptKeys) {
      pruned[key] = hourly[key];
    }
    conv.hourly = pruned;
    changed = true;
  }
  return changed;
}

function pruneOldDailyBuckets(store: PersistedStore, nowMs: number): boolean {
  const anchorMs = getNoonAnchorMs(nowMs);
  const cutoffDate = formatLocalDate(
    new Date(anchorMs - DAILY_RETENTION_DAYS * MS_PER_DAY),
  );
  let changed = false;
  for (const conv of Object.values(store.conversations)) {
    const daily = conv.daily;
    if (!daily) continue;
    const keys = Object.keys(daily);
    if (keys.length === 0) continue;
    const keptKeys = keys.filter((key) => key >= cutoffDate);
    if (keptKeys.length === keys.length) continue;
    const pruned: Record<string, DailyBucket> = {};
    for (const key of keptKeys) {
      pruned[key] = daily[key];
    }
    conv.daily = pruned;
    changed = true;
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
    stepCount: parsed.stepCount,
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
    hourly: parsed.hourly,
    byModel: parsed.byModel,
    recentSteps: parsed.steps.slice(-PERSISTED_STEPS_CAP),
  };
}

export function syncTranscripts(): PersistedStore {
  const store = loadStore();
  const brainDirs = getBrainDirs();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let dirty = false;
  const locallyTouchedIds = new Set<string>();

  let readableDirs = 0;
  let hadUnexpectedDirError = false;
  const transientIds = new Set<string>();
  const liveCandidates = new Map<
    string,
    { filePath: string; stat: fs.Stats; brainDir: string }
  >();

  for (const dir of brainDirs) {
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
      readableDirs += 1;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        hadUnexpectedDirError = true;
      }
      continue;
    }

    for (const dirent of dirEntries) {
      if (!dirent.isDirectory()) continue;
      const id = dirent.name;
      const filePath = path.join(
        dir,
        id,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          // Transient I/O or permission error: preserve existing record instead of marking deleted
          transientIds.add(id);
        }
        continue;
      }

      const prev = liveCandidates.get(id);
      if (
        !prev ||
        stat.mtimeMs > prev.stat.mtimeMs ||
        (stat.mtimeMs === prev.stat.mtimeMs && stat.size > prev.stat.size)
      ) {
        liveCandidates.set(id, { filePath, stat, brainDir: dir });
      }
    }
  }

  const brainReadable = readableDirs > 0;

  if (brainReadable) {
    for (const [id, candidate] of liveCandidates.entries()) {
      convBrainDirMap.set(id, candidate.brainDir);
      const { filePath, stat } = candidate;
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
          parsedStepsCache.set(id, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            steps: parsed.steps,
          });
          if (parsedStepsCache.size > PARSED_STEPS_CACHE_LIMIT) {
            const oldestKey = parsedStepsCache.keys().next().value;
            if (oldestKey !== undefined) {
              parsedStepsCache.delete(oldestKey);
            }
          }
          locallyTouchedIds.add(id);
          dirty = true;
        }
      }
    }

    if (!hadUnexpectedDirError) {
      for (const conv of Object.values(store.conversations)) {
        if (
          !conv.deleted &&
          !liveCandidates.has(conv.id) &&
          !transientIds.has(conv.id)
        ) {
          conv.deleted = true;
          conv.deletedAt = nowIso;
          convBrainDirMap.delete(conv.id);
          locallyTouchedIds.add(conv.id);
          dirty = true;
        }
      }
    }
  }

  if (pruneOldDeletedSteps(store, nowMs)) {
    dirty = true;
  }

  if (pruneHourlyBuckets(store, nowMs)) {
    dirty = true;
  }

  if (pruneOldDailyBuckets(store, nowMs)) {
    dirty = true;
  }

  if (dirty && !storeReadOnlyFutureVersion && brainReadable) {
    const historyPath = getHistoryFilePath();
    const release = acquireStoreLock(historyPath);
    try {
      // Re-check disk before writing to avoid lost updates from concurrent processes
      try {
        const st = fs.statSync(historyPath);
        if (
          st.isFile() &&
          (st.mtimeMs !== lastStoreMtimeMs || st.size !== lastStoreSize)
        ) {
          const diskRes = readStoreFromDisk(historyPath);
          if (diskRes.version !== null && diskRes.version > 2) {
            storeReadOnlyFutureVersion = true;
            return store;
          }
          if (diskRes.store) {
            mergeConcurrentDiskStore(store, diskRes.store, locallyTouchedIds);
          }
        }
      } catch {
        // Proceed with local store if disk check fails
      }

      store.updatedAt = nowIso;
      saveStoreAtomic(store);
    } catch (err) {
      console.error('Failed to persist cache-monitor history:', err);
    } finally {
      release?.();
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

  const runSyncSafely = () => {
    try {
      const store = syncTranscripts();
      refreshWatchers(store);
      void triggerHubSync(getDataDir(), () => loadStore().conversations);
    } catch (err) {
      console.error('Background sync failed:', err);
    }
  };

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
      runSyncSafely();
    }, SYNC_DEBOUNCE_MS);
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
    const brainDirs = getBrainDirs();
    for (const dir of brainDirs) {
      ensureWatcher(dir, desired);
    }

    const activeRecent = Object.values(store.conversations)
      .filter((c) => !c.deleted)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_WATCHED_CONVERSATIONS);

    for (const conv of activeRecent) {
      const ownerDir = convBrainDirMap.get(conv.id);
      if (ownerDir) {
        const logsDir = path.join(ownerDir, conv.id, '.system_generated', 'logs');
        ensureWatcher(logsDir, desired);
        continue;
      }
      for (const dir of brainDirs) {
        const logsDir = path.join(dir, conv.id, '.system_generated', 'logs');
        if (fs.existsSync(logsDir)) {
          ensureWatcher(logsDir, desired);
          break;
        }
      }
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

  runSyncSafely();

  const fallbackTimer = setInterval(() => {
    if (stopped) return;
    pendingSync = false;
    runSyncSafely();
  }, FALLBACK_SYNC_INTERVAL_MS);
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
        try {
          syncTranscripts();
        } catch (err) {
          console.error('Final sync on stop failed:', err);
        }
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
    deviceId: item.deviceId,
    deviceName: item.deviceName,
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
  days = DEFAULT_DAILY_TREND_DAYS,
): {
  dailyTrends: DailyTrendPoint[];
  convIdsByDate: Map<string, Set<string>>;
} {
  const safeDays = Math.max(1, Math.floor(days));
  const anchorMs = getNoonAnchorMs(Date.now());

  const bucketMap = new Map<
    string,
    {
      point: DailyTrendPoint;
      convIds: Set<string>;
    }
  >();
  const orderedDates: string[] = [];

  for (let offset = safeDays - 1; offset >= 0; offset -= 1) {
    const key = formatLocalDate(new Date(anchorMs - offset * MS_PER_DAY));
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
      foldBucketIntoPeriod(
        target.point,
        target.convIds,
        conv.id,
        conv.model || 'unknown',
        dayBucket,
      );
    }
  }

  const convIdsByDate = new Map<string, Set<string>>();
  const dailyTrends = orderedDates.map((key) => {
    const bucket = bucketMap.get(key)!;
    const { point, convIds } = bucket;
    convIdsByDate.set(key, convIds);
    point.conversationCount = convIds.size;
    point.hitRate =
      point.stepCount > 0 && point.totalInput > 0
        ? point.totalCacheRead / point.totalInput
        : null;
    return point;
  });

  return { dailyTrends, convIdsByDate };
}

function createEmptyHourlyPoint(hourKey: string): HourlyTrendPoint {
  return {
    date: hourKey.slice(0, 10),
    hourKey,
    label: `${hourKey.slice(11, 13)}:00`,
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
  };
}

function buildHourlyTrendPoints(
  hourKeys: string[],
  conversations: PersistedConversation[],
): HourlyTrendPoint[] {
  const bucketMap = new Map<
    string,
    {
      point: HourlyTrendPoint;
      convIds: Set<string>;
    }
  >();
  for (const key of hourKeys) {
    bucketMap.set(key, {
      point: createEmptyHourlyPoint(key),
      convIds: new Set<string>(),
    });
  }

  for (const conv of conversations) {
    const hourly = conv.hourly || {};
    for (const [hourKey, hourBucket] of Object.entries(hourly)) {
      const target = bucketMap.get(hourKey);
      if (!target) continue;
      foldBucketIntoPeriod(
        target.point,
        target.convIds,
        conv.id,
        conv.model || 'unknown',
        hourBucket,
      );
    }
  }

  return hourKeys.map((key) => {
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

function buildHourlyTrends(
  conversations: PersistedConversation[],
): {
  last24hTrends: HourlyTrendPoint[];
  todayHourlyTrends: HourlyTrendPoint[];
} {
  const nowMs = Date.now();
  const { dateKey: todayDate, hour: currentHour } = getTzParts(nowMs);
  const currentHourMs = hourKeyToUtcMs(`${todayDate}T${currentHour}`);

  const last24Keys: string[] = [];
  for (let offset = 23; offset >= 0; offset -= 1) {
    last24Keys.push(utcMsToHourKey(currentHourMs - offset * MS_PER_HOUR));
  }

  const todayKeys: string[] = [];
  for (let hour = 0; hour <= 23; hour += 1) {
    todayKeys.push(`${todayDate}T${pad2(hour)}`);
  }

  return {
    last24hTrends: buildHourlyTrendPoints(last24Keys, conversations),
    todayHourlyTrends: buildHourlyTrendPoints(todayKeys, conversations),
  };
}

function buildWeeklyTrends(
  dailyTrends: DailyTrendPoint[],
  convIdsByDate: Map<string, Set<string>>,
): WeeklyTrendPoint[] {
  const dayByDate = new Map<string, DailyTrendPoint>();
  for (const day of dailyTrends) {
    dayByDate.set(day.date, day);
  }
  const todayDate =
    dailyTrends.length > 0
      ? dailyTrends[dailyTrends.length - 1].date
      : formatLocalDate(new Date());
  const currentMondayMs =
    dateKeyToUtcMs(todayDate) - mondayOffsetOf(todayDate) * MS_PER_DAY;

  const weeks: WeeklyTrendPoint[] = [];
  for (let w = WEEKLY_TREND_WEEKS - 1; w >= 0; w -= 1) {
    const weekStartMs = currentMondayMs - w * WEEKLY_BUCKET_DAYS * MS_PER_DAY;
    const weekEndMs = weekStartMs + (WEEKLY_BUCKET_DAYS - 1) * MS_PER_DAY;
    const startDate = utcMsToDateKey(weekStartMs);
    const endDate = utcMsToDateKey(weekEndMs);
    const weekConvIds = new Set<string>();
    const point: WeeklyTrendPoint = {
      startDate,
      endDate,
      label: startDate.slice(5),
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
    };
    for (let d = 0; d < WEEKLY_BUCKET_DAYS; d += 1) {
      const dayKey = utcMsToDateKey(weekStartMs + d * MS_PER_DAY);
      const day = dayByDate.get(dayKey);
      if (!day) continue;
      point.totalInput += day.totalInput;
      point.totalCacheRead += day.totalCacheRead;
      point.totalUncachedInput += day.totalUncachedInput;
      point.totalOutput += day.totalOutput;
      point.totalTokens += day.totalTokens;
      point.stepCount += day.stepCount;
      point.coldCacheCount += day.coldCacheCount;
      const dayConvIds = convIdsByDate.get(dayKey);
      if (dayConvIds) {
        for (const id of dayConvIds) {
          weekConvIds.add(id);
        }
      }
      for (const [modelName, mBucket] of Object.entries(day.models || {})) {
        mergeModelBucket(point.models, modelName, mBucket);
      }
    }
    point.conversationCount = weekConvIds.size;
    point.hitRate =
      point.totalInput > 0 ? point.totalCacheRead / point.totalInput : null;
    weeks.push(point);
  }
  return weeks;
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
    const entries = getConversationModelEntries(conv);
    for (const [rawModel, src] of entries) {
      const model = normalizeModelName(rawModel);
      const normalized = normalizeModelBucket(src);
      if (normalized.stepCount === 0 && normalized.totalTokens === 0) continue;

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
      item.bucket.totalInput += normalized.totalInput;
      item.bucket.totalCacheRead += normalized.totalCacheRead;
      item.bucket.totalUncachedInput += normalized.totalUncachedInput;
      item.bucket.totalOutput += normalized.totalOutput;
      item.bucket.totalTokens += normalized.totalTokens;
      item.bucket.stepCount += normalized.stepCount;
      item.bucket.coldCacheCount += normalized.coldCacheCount;
      item.convIds.add(conv.id);
      if (conv.mtimeMs >= item.lastUsedMs) {
        item.lastUsedMs = conv.mtimeMs;
        item.lastUsedAt = conv.updatedAt;
      }
      grandTotalTokens += normalized.totalTokens;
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
            : null,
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

export function getConversationStats(
  conversationId?: string,
  maxSteps = DEFAULT_MAX_STEPS,
  deviceId?: string,
): CacheStatsResult {
  const brainDirs = getBrainDirs();
  const brainDir = brainDirs[0];
  const dataDir = getDataDir();
  const store = syncTranscripts();
  void triggerHubSync(dataDir, () => store.conversations, 2_000);
  const identity = getLocalDeviceIdentity(dataDir);
  const remote = loadRemoteCache(dataDir);
  const syncStatus = getSyncStatus(dataDir);

  const mergedById = new Map<string, PersistedConversation>();
  for (const conv of Object.values(store.conversations)) {
    mergedById.set(conv.id, {
      ...conv,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
    });
  }
  for (const conv of remote.conversations) {
    const existing = mergedById.get(conv.id);
    if (isNewerConversation(conv, existing)) {
      mergedById.set(conv.id, conv);
    }
  }

  const localDeviceInfo: DeviceInfo = {
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    lastSyncAt: store.updatedAt || new Date().toISOString(),
    conversationCount: Object.keys(store.conversations).length,
  };
  const deviceMap = new Map<string, DeviceInfo>();
  deviceMap.set(identity.deviceId, localDeviceInfo);
  for (const dev of remote.devices) {
    if (dev.deviceId !== identity.deviceId) {
      deviceMap.set(dev.deviceId, dev);
    }
  }
  const devices = Array.from(deviceMap.values());

  const requestedDeviceId =
    typeof deviceId === 'string' && deviceId.trim() && deviceId.trim() !== 'all'
      ? deviceId.trim()
      : '';
  const selectedDeviceId =
    requestedDeviceId && deviceMap.has(requestedDeviceId)
      ? requestedDeviceId
      : 'all';

  const allConvs = Array.from(mergedById.values())
    .filter((c) => selectedDeviceId === 'all' || c.deviceId === selectedDeviceId)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const safeMaxSteps =
    typeof maxSteps === 'number' && Number.isFinite(maxSteps) && maxSteps > 0
      ? Math.min(MAX_STEPS_LIMIT, Math.floor(maxSteps))
      : DEFAULT_MAX_STEPS;

  const requestedId =
    typeof conversationId === 'string' ? conversationId.trim() : '';
  let autoFollow = requestedId.length === 0;
  let requestedNotFound = false;

  let selected: PersistedConversation | undefined;
  if (!autoFollow) {
    selected = allConvs.find((c) => c.id === requestedId);
    if (!selected) {
      requestedNotFound = true;
      autoFollow = true;
    }
  }

  if (!selected) {
    selected =
      allConvs.find((item) => !item.deleted && item.stepCount > 0) ||
      allConvs.find((item) => !item.deleted) ||
      allConvs.find((item) => item.stepCount > 0) ||
      allConvs[0];
  }

  const { dailyTrends, convIdsByDate } = buildDailyTrends(
    allConvs,
    DEFAULT_DAILY_TREND_DAYS,
  );
  const hourlyTrends = buildHourlyTrends(allConvs);
  const weeklyTrends = buildWeeklyTrends(dailyTrends, convIdsByDate);
  const modelUsage = buildModelUsage(allConvs);
  const todaySummary = dailyTrends[dailyTrends.length - 1];
  const todayDate = todaySummary.date;
  const timezone = getTimeZone();

  const periodSummary: PeriodSummary = {
    last7dHitRate: computeWindowHitRate(dailyTrends.slice(-7)),
    last30dHitRate: computeWindowHitRate(dailyTrends.slice(-30)),
    last90dHitRate: computeWindowHitRate(dailyTrends.slice(-90)),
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
      brainDirs,
      timezone,
      todayDate,
      todaySummary,
      periodSummary,
      dailyTrends,
      last24hTrends: hourlyTrends.last24hTrends,
      todayHourlyTrends: hourlyTrends.todayHourlyTrends,
      weeklyTrends,
      modelUsage,
      autoFollow,
      requestedNotFound,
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
      devices,
      selectedDeviceId,
      sync: syncStatus,
    };
  }

  let recentSteps = selected.recentSteps.slice(-safeMaxSteps);
  const isLocalSelected = !selected.deviceId || selected.deviceId === identity.deviceId;
  if (
    isLocalSelected &&
    !selected.deleted &&
    safeMaxSteps > selected.recentSteps.length &&
    selected.stepCount > selected.recentSteps.length
  ) {
    const cached = parsedStepsCache.get(selected.id);
    if (
      cached &&
      cached.mtimeMs === selected.mtimeMs &&
      cached.size === selected.size
    ) {
      recentSteps = cached.steps.slice(-safeMaxSteps);
    } else {
      const found = findTranscriptPath(selected.id, brainDirs);
      if (found) {
        try {
          const fullParsed = parseTranscriptFile(
            selected.id,
            found.filePath,
            found.stat.mtimeMs,
            found.stat.size,
            MAX_STEPS_LIMIT,
          );
          if (fullParsed) {
            convBrainDirMap.set(selected.id, found.brainDir);
            parsedStepsCache.set(selected.id, {
              mtimeMs: found.stat.mtimeMs,
              size: found.stat.size,
              steps: fullParsed.steps,
            });
            recentSteps = fullParsed.steps.slice(-safeMaxSteps);
          }
        } catch {
          // fallback to persisted recentSteps
        }
      }
    }
  }

  const latestStep =
    recentSteps.length > 0 ? recentSteps[recentSteps.length - 1] : null;

  return {
    generatedAt: new Date().toISOString(),
    brainDir,
    brainDirs,
    timezone,
    todayDate,
    todaySummary,
    periodSummary,
    dailyTrends,
    last24hTrends: hourlyTrends.last24hTrends,
    todayHourlyTrends: hourlyTrends.todayHourlyTrends,
    weeklyTrends,
    modelUsage,
    autoFollow,
    requestedNotFound,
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
      deviceId: selected.deviceId,
      deviceName: selected.deviceName,
    },
    latestStep,
    recentSteps,
    conversations,
    globalSummary,
    persistence,
    devices,
    selectedDeviceId,
    sync: syncStatus,
  };
}
