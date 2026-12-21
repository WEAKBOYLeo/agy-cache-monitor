import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  getDocumentTheme,
} from '@modelcontextprotocol/ext-apps';
import { normalizeModelName } from './sync-types.js';
import type {
  CacheStatsResult,
  ConversationSummaryItem,
  DailyTrendPoint,
  HourlyTrendPoint,
  ModelUsageBucket,
  StepMetric,
  WeeklyTrendPoint,
} from './transcript.js';

type TabId = 'overview' | 'conversations' | 'detail';
type RangeKey = '24h' | 'today' | '7d' | '30d' | '15w';
type StackMode = 'composition' | 'model';
type SortKey = 'tokens_desc' | 'recent' | 'rate_desc';
type StatusFilter = 'all' | 'active' | 'deleted';

const APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.0.0';
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_BACKOFF_MS = 60_000;
const CLOCK_INTERVAL_MS = 30_000;
const SEARCH_DEBOUNCE_MS = 150;
const OUTPUT_BAR_SCALE = 4;
const UTC8_OFFSET_MS = 8 * 3_600_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const THEME_STORAGE_KEY = 'agy-cache-monitor:theme';
const MODEL_PALETTE = [
  '#60a5fa',
  '#34d399',
  '#c084fc',
  '#fbbf24',
  '#fb7185',
  '#22d3ee',
  '#a3e635',
  '#f97316',
];
const OTHER_MODEL_COLOR = '#64748b';

interface NormalizedPoint {
  key: string;
  label: string;
  title: string;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  hitRate: number | null;
  stepCount: number;
  coldCacheCount: number;
  models: Record<string, ModelUsageBucket>;
}

interface AggregatedModel {
  model: string;
  totalTokens: number;
  totalInput: number;
  totalCacheRead: number;
  totalUncachedInput: number;
  totalOutput: number;
  stepCount: number;
  coldCacheCount: number;
  share: number;
  hitRate: number | null;
}

const RANGE_LABELS: Record<RangeKey, { kpi: string; chart: string; model: string }> = {
  '24h': {
    kpi: '近 24 小时总消耗',
    chart: '最近 24 小时逐时 Token 消耗趋势',
    model: '近 24 小时按模型消耗',
  },
  today: {
    kpi: '今日总消耗',
    chart: '今日每小时 Token 消耗趋势',
    model: '今日按模型消耗',
  },
  '7d': {
    kpi: '近 7 天总消耗',
    chart: '近 7 天每日 Token 消耗趋势',
    model: '近 7 天按模型消耗',
  },
  '30d': {
    kpi: '近 30 天总消耗',
    chart: '近 30 天每日 Token 消耗趋势',
    model: '近 30 天按模型消耗',
  },
  '15w': {
    kpi: '近 15 周总消耗',
    chart: '近 15 周每周 Token 消耗趋势',
    model: '近 15 周按模型消耗',
  },
};

const MAX_RANGE_DAYS: Record<RangeKey, number> = {
  today: 0,
  '24h': 1,
  '7d': 6,
  '30d': 29,
  '15w': 104,
};

// Register global error handlers before any DOM queries so missing elements are surfaced cleanly
function showError(message: string | null): void {
  const banner = document.getElementById('error-banner');
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.textContent = '';
  } else {
    banner.hidden = false;
    banner.textContent = message;
  }
}

window.addEventListener('error', (event) => {
  showError(
    `页面脚本异常: ${event.message || String(event.error || 'unknown error')}`,
  );
});

window.addEventListener('unhandledrejection', (event) => {
  const reason =
    event.reason instanceof Error ? event.reason.message : String(event.reason);
  showError(`异步异常: ${reason}`);
});

let activeTab: TabId = 'overview';
let activeRange: RangeKey = 'today';
let stackMode: StackMode = 'composition';
let showHitLine = true;
let selectedModel: string | null = null;
let selectedConvId = ''; // '' = 自动跟随最新对话
let selectedDeviceId = 'all';
let lastDevicesSig = '';
let searchQuery = '';
let statusFilter: StatusFilter = 'all';
let sortKey: SortKey = 'tokens_desc';
let inFlight = false;
let pendingRefresh = false;
let consecutiveErrors = 0;
let lastStats: CacheStatsResult | null = null;
let pollTimer: number | null = null;
let searchDebounceTimer: number | null = null;
let lastConvOptionsSig = '';
let lastAllConvSig = '';
let lastDetailStepsSig = '';
let lastTooltipKey = '';
let currentPoints: NormalizedPoint[] = [];
let userThemeOverride: 'light' | 'dark' | null = readSavedTheme();

function readSavedTheme(): 'light' | 'dark' | null {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // localStorage may be unavailable in sandboxed iframe
  }
  return null;
}

function saveUserTheme(theme: 'light' | 'dark'): void {
  userThemeOverride = theme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore storage errors
  }
}

if (userThemeOverride) {
  document.documentElement.setAttribute('data-theme', userThemeOverride);
  document.documentElement.style.colorScheme = userThemeOverride;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return node as T;
}

const el = {
  refreshBtn: byId<HTMLButtonElement>('refresh-btn'),
  themeBtn: byId<HTMLButtonElement>('theme-btn'),
  deviceFilter: byId<HTMLSelectElement>('device-filter'),
  utc8Clock: byId<HTMLElement>('utc8-clock'),
  errorBanner: byId<HTMLElement>('error-banner'),
  globalRangeWrap: byId<HTMLElement>('global-range-wrap'),
  navTabs: Array.from(document.querySelectorAll<HTMLButtonElement>('.topbar [data-tab]')),
  rangeButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('.range-btn')),
  stackButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-stack]')),
  panes: {
    overview: byId<HTMLElement>('view-overview'),
    conversations: byId<HTMLElement>('view-conversations'),
    detail: byId<HTMLElement>('view-detail'),
  },
  // Overview KPIs
  kpiTotalTitle: byId<HTMLElement>('kpi-total-title'),
  kpiTotalDelta: byId<HTMLElement>('kpi-total-delta'),
  kpiTotalVal: byId<HTMLElement>('kpi-total-val'),
  kpiTotalUnit: byId<HTMLElement>('kpi-total-unit'),
  kpiTotalDate: byId<HTMLElement>('kpi-total-date'),
  kpiTotalActivity: byId<HTMLElement>('kpi-total-activity'),
  kpiInputShare: byId<HTMLElement>('kpi-input-share'),
  kpiInputVal: byId<HTMLElement>('kpi-input-val'),
  kpiInputUnit: byId<HTMLElement>('kpi-input-unit'),
  barCache: byId<HTMLElement>('bar-cache'),
  barUncached: byId<HTMLElement>('bar-uncached'),
  kpiCacheSub: byId<HTMLElement>('kpi-cache-sub'),
  kpiUncachedSub: byId<HTMLElement>('kpi-uncached-sub'),
  kpiOutputShare: byId<HTMLElement>('kpi-output-share'),
  kpiOutputVal: byId<HTMLElement>('kpi-output-val'),
  kpiOutputUnit: byId<HTMLElement>('kpi-output-unit'),
  barOutput: byId<HTMLElement>('bar-output'),
  kpiOutputAvg: byId<HTMLElement>('kpi-output-avg'),
  kpiHitBadge: byId<HTMLElement>('kpi-hit-badge'),
  kpiHitVal: byId<HTMLElement>('kpi-hit-val'),
  kpiHitSaved: byId<HTMLElement>('kpi-hit-saved'),
  kpiHitCold: byId<HTMLElement>('kpi-hit-cold'),
  // Trend chart
  trendTitle: byId<HTMLElement>('trend-title'),
  hitLineToggle: byId<HTMLButtonElement>('hit-line-toggle'),
  trendLegend: byId<HTMLElement>('trend-legend'),
  trendChartWrap: byId<HTMLElement>('trend-chart-wrap'),
  // Model breakdown
  modelCardTitle: byId<HTMLElement>('model-card-title'),
  clearModelFilter: byId<HTMLButtonElement>('clear-model-filter'),
  modelList: byId<HTMLElement>('model-list'),
  // Recent conversations
  recentConvTitle: byId<HTMLElement>('recent-conv-title'),
  gotoAllConvs: byId<HTMLButtonElement>('goto-all-convs'),
  recentConvList: byId<HTMLElement>('recent-conv-list'),
  // All conversations
  convSearch: byId<HTMLInputElement>('conv-search'),
  convStatus: byId<HTMLSelectElement>('conv-status'),
  convSort: byId<HTMLSelectElement>('conv-sort'),
  convCountPill: byId<HTMLElement>('conv-count-pill'),
  allConvList: byId<HTMLElement>('all-conv-list'),
  // Detail
  detailSelect: byId<HTMLSelectElement>('detail-select'),
  btnBackOverview: byId<HTMLButtonElement>('btn-back-overview'),
  dtModelPill: byId<HTMLElement>('dt-model-pill'),
  dtTotalVal: byId<HTMLElement>('dt-total-val'),
  dtTotalUnit: byId<HTMLElement>('dt-total-unit'),
  dtIoSub: byId<HTMLElement>('dt-io-sub'),
  dtHitBadge: byId<HTMLElement>('dt-hit-badge'),
  dtHitVal: byId<HTMLElement>('dt-hit-val'),
  dtCacheBar: byId<HTMLElement>('dt-cache-bar'),
  dtUncachedBar: byId<HTMLElement>('dt-uncached-bar'),
  dtUpdatedPill: byId<HTMLElement>('dt-updated-pill'),
  dtStepsVal: byId<HTMLElement>('dt-steps-val'),
  dtColdSub: byId<HTMLElement>('dt-cold-sub'),
  dtChartWrap: byId<HTMLElement>('dt-chart-wrap'),
  dtTableBody: byId<HTMLElement>('dt-table-body'),
  // Tooltip
  chartTooltip: byId<HTMLElement>('chart-tooltip'),
};

// ---------- Formatting helpers ----------

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function fmtM(tokens: number): { val: string; unit: string } {
  if (!Number.isFinite(tokens) || tokens <= 0) return { val: '0.0', unit: 'K' };
  if (tokens >= 1_000_000) return { val: (tokens / 1_000_000).toFixed(2), unit: 'M' };
  return { val: (tokens / 1_000).toFixed(1), unit: 'K' };
}

function fmtCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.round(tokens).toLocaleString();
}

function fmtExact(tokens: number): string {
  if (!Number.isFinite(tokens)) return '0';
  return Math.round(tokens).toLocaleString();
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '--';
  return `${(rate * 100).toFixed(1)}%`;
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function rateLevel(
  rate: number | null | undefined,
): 'high' | 'mid' | 'low' {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return 'mid';
  if (rate >= 0.8) return 'high';
  if (rate >= 0.5) return 'mid';
  return 'low';
}

function healthText(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '暂无数据';
  if (rate >= 0.8) return '热缓存';
  if (rate >= 0.5) return '中等';
  return '偏低';
}

// ---------- UTC+8 time helpers ----------

function getUtc8Parts(ms: number = Date.now()): {
  dateKey: string;
  hh: string;
  mm: string;
  ss: string;
} {
  const shifted = new Date(ms + UTC8_OFFSET_MS);
  return {
    dateKey: `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`,
    hh: pad2(shifted.getUTCHours()),
    mm: pad2(shifted.getUTCMinutes()),
    ss: pad2(shifted.getUTCSeconds()),
  };
}

function fmtUtc8Time(iso: string): string {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const p = getUtc8Parts(d.getTime());
  return `${p.hh}:${p.mm}:${p.ss}`;
}

function fmtUtc8Short(iso: string): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  const p = getUtc8Parts(d.getTime());
  return `${p.dateKey.slice(5)} ${p.hh}:${p.mm}`;
}

function daysAgoOf(localDate: string, todayDate: string): number {
  const todayMs = Date.parse(todayDate);
  const localMs = Date.parse(localDate);
  if (!Number.isFinite(todayMs) || !Number.isFinite(localMs)) return 0;
  return Math.max(0, Math.round((todayMs - localMs) / MS_PER_DAY));
}

function updateClock(): void {
  const p = getUtc8Parts();
  el.utc8Clock.textContent = `${p.hh}:${p.mm}`;
}

// ---------- Color helpers ----------

const assignedModelColors = new Map<string, string>();

function getModelColor(name: string): string {
  if (!name || name === '其他') return OTHER_MODEL_COLOR;
  const cached = assignedModelColors.get(name);
  if (cached) return cached;

  let color: string;
  if (assignedModelColors.size < MODEL_PALETTE.length) {
    color = MODEL_PALETTE[assignedModelColors.size];
  } else {
    let hash = 0;
    for (let i = 0; i < name.length; i += 1) {
      hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
    }
    const hue = (hash * 137.508) % 360;
    color = `hsl(${Math.round(hue)}, 72%, 62%)`;
  }
  assignedModelColors.set(name, color);
  return color;
}

function niceMax(raw: number): number {
  if (raw <= 0) return 1_000_000;
  const exp = Math.floor(Math.log10(raw));
  const pow = 10 ** exp;
  const n = raw / pow;
  if (n <= 1.2) return 1.2 * pow;
  if (n <= 1.5) return 1.5 * pow;
  if (n <= 2) return 2 * pow;
  if (n <= 2.5) return 2.5 * pow;
  if (n <= 3) return 3 * pow;
  if (n <= 4) return 4 * pow;
  if (n <= 5) return 5 * pow;
  if (n <= 6) return 6 * pow;
  if (n <= 8) return 8 * pow;
  return 10 * pow;
}

// ---------- Tooltip ----------

function positionTooltip(x: number, y: number): void {
  const tip = el.chartTooltip;
  const margin = 12;
  const offset = 14;
  const rect = tip.getBoundingClientRect();
  let left = x + offset;
  let top = y + offset;
  if (left + rect.width + margin > window.innerWidth) {
    left = Math.max(margin, x - rect.width - offset);
  }
  if (top + rect.height + margin > window.innerHeight) {
    top = Math.max(margin, y - rect.height - offset);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showTooltip(key: string, htmlBuilder: () => string, x: number, y: number): void {
  const tip = el.chartTooltip;
  if (lastTooltipKey !== key || tip.hidden) {
    lastTooltipKey = key;
    tip.innerHTML = htmlBuilder();
    tip.hidden = false;
  }
  positionTooltip(x, y);
}

function hideTooltip(): void {
  lastTooltipKey = '';
  el.chartTooltip.hidden = true;
}

function buildPointTooltipHtml(pt: NormalizedPoint): string {
  if (pt.totalTokens <= 0) {
    return `<div class="tt-head"><span class="tt-title mono">${escapeHtml(pt.title)}</span><span class="pill">无调用</span></div>
      <div class="tt-rows"><div class="tt-row"><span class="tt-key">Token 消耗</span><span class="tt-val mono">0</span></div></div>`;
  }
  const lvl = rateLevel(pt.hitRate);
  const topModels = Object.entries(pt.models || {})
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
    .slice(0, 3);
  const modelsHtml = topModels.length
    ? `<div class="tt-div"></div>
       <div class="tt-sec">时段主要模型</div>
       <div class="tt-rows">
         ${topModels
           .map(([name, m]) => {
             const mHit = m.totalInput > 0 ? m.totalCacheRead / m.totalInput : null;
             return `<div class="tt-row">
               <span class="tt-key mono"><span class="tt-dot" style="background:${getModelColor(name)}"></span>${escapeHtml(name)}</span>
               <span class="tt-val mono">${fmtCompact(m.totalTokens)} · ${fmtPct(mHit)}</span>
             </div>`;
           })
           .join('')}
       </div>`
    : '';

  return `<div class="tt-head">
      <span class="tt-title mono">${escapeHtml(pt.title)}</span>
      <span class="tt-val mono rate-${lvl}">${fmtPct(pt.hitRate)}</span>
    </div>
    <div class="tt-rows">
      <div class="tt-row"><span class="tt-key">总消耗</span><span class="tt-val mono">${fmtCompact(pt.totalTokens)} (${fmtExact(pt.totalTokens)})</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-cache)"></span>Cache Read</span><span class="tt-val mono">${fmtCompact(pt.totalCacheRead)}</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-uncached)"></span>Uncached Input</span><span class="tt-val mono">${fmtCompact(pt.totalUncachedInput)}</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-output)"></span>Output</span><span class="tt-val mono">${fmtCompact(pt.totalOutput)}</span></div>
      <div class="tt-row"><span class="tt-key">调用步数</span><span class="tt-val mono">${pt.stepCount} 步 · 冷启动 ${pt.coldCacheCount}</span></div>
    </div>
    ${modelsHtml}`;
}

function buildStepTooltipHtml(step: StepMetric): string {
  const lvl = rateLevel(step.hitRate);
  return `<div class="tt-head">
      <span class="tt-title mono">#${step.stepIndex} · ${escapeHtml(fmtUtc8Time(step.createdAt))}</span>
      <span class="tt-val mono rate-${lvl}">${fmtPct(step.hitRate)}</span>
    </div>
    <div class="tt-rows">
      <div class="tt-row"><span class="tt-key">模型</span><span class="tt-val mono">${escapeHtml(step.model || 'unknown')}</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-cache)"></span>Cache Read</span><span class="tt-val mono">${fmtExact(step.cacheRead)}</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-uncached)"></span>Uncached Input</span><span class="tt-val mono">${fmtExact(step.uncachedInput)}</span></div>
      <div class="tt-row"><span class="tt-key"><span class="tt-dot" style="background:var(--c-output)"></span>Output</span><span class="tt-val mono">${fmtExact(step.outputTokens)}</span></div>
    </div>`;
}

// ---------- Window data helpers ----------

function normalizeHourlyPoint(pt: HourlyTrendPoint): NormalizedPoint {
  return {
    key: pt.hourKey,
    label: pt.label,
    title: `${pt.date} ${pt.label} UTC+8`,
    totalTokens: pt.totalTokens,
    totalInput: pt.totalInput,
    totalCacheRead: pt.totalCacheRead,
    totalUncachedInput: pt.totalUncachedInput,
    totalOutput: pt.totalOutput,
    hitRate: pt.hitRate,
    stepCount: pt.stepCount,
    coldCacheCount: pt.coldCacheCount,
    models: pt.models || {},
  };
}

function normalizeDailyPoint(pt: DailyTrendPoint): NormalizedPoint {
  return {
    key: pt.date,
    label: pt.date.slice(5),
    title: `${pt.date} UTC+8`,
    totalTokens: pt.totalTokens,
    totalInput: pt.totalInput,
    totalCacheRead: pt.totalCacheRead,
    totalUncachedInput: pt.totalUncachedInput,
    totalOutput: pt.totalOutput,
    hitRate: pt.hitRate,
    stepCount: pt.stepCount,
    coldCacheCount: pt.coldCacheCount,
    models: pt.models || {},
  };
}

function normalizeWeeklyPoint(pt: WeeklyTrendPoint): NormalizedPoint {
  return {
    key: `${pt.startDate}~${pt.endDate}`,
    label: pt.label,
    title: `${pt.startDate} ~ ${pt.endDate} (周汇总)`,
    totalTokens: pt.totalTokens,
    totalInput: pt.totalInput,
    totalCacheRead: pt.totalCacheRead,
    totalUncachedInput: pt.totalUncachedInput,
    totalOutput: pt.totalOutput,
    hitRate: pt.hitRate,
    stepCount: pt.stepCount,
    coldCacheCount: pt.coldCacheCount,
    models: pt.models || {},
  };
}

function getWindowPoints(stats: CacheStatsResult): NormalizedPoint[] {
  switch (activeRange) {
    case '24h':
      return stats.last24hTrends.map(normalizeHourlyPoint);
    case 'today':
      return stats.todayHourlyTrends.map(normalizeHourlyPoint);
    case '7d':
      return stats.dailyTrends.slice(-7).map(normalizeDailyPoint);
    case '30d':
      return stats.dailyTrends.slice(-30).map(normalizeDailyPoint);
    case '15w':
      return stats.weeklyTrends.map(normalizeWeeklyPoint);
  }
}

function filterPointByModel(pt: NormalizedPoint, modelName: string | null): NormalizedPoint {
  if (!modelName) return pt;
  const m = pt.models?.[modelName];
  if (!m) {
    return {
      ...pt,
      totalTokens: 0,
      totalInput: 0,
      totalCacheRead: 0,
      totalUncachedInput: 0,
      totalOutput: 0,
      hitRate: null,
      stepCount: 0,
      coldCacheCount: 0,
      models: {},
    };
  }
  return {
    ...pt,
    totalTokens: m.totalTokens,
    totalInput: m.totalInput,
    totalCacheRead: m.totalCacheRead,
    totalUncachedInput: m.totalUncachedInput,
    totalOutput: m.totalOutput,
    hitRate: m.totalInput > 0 ? m.totalCacheRead / m.totalInput : null,
    stepCount: m.stepCount,
    coldCacheCount: m.coldCacheCount,
    models: { [modelName]: m },
  };
}

function aggregateModels(points: NormalizedPoint[]): AggregatedModel[] {
  const map = new Map<string, AggregatedModel>();
  let grandTotal = 0;
  for (const pt of points) {
    for (const [name, b] of Object.entries(pt.models || {})) {
      let cur = map.get(name);
      if (!cur) {
        cur = {
          model: name,
          totalTokens: 0,
          totalInput: 0,
          totalCacheRead: 0,
          totalUncachedInput: 0,
          totalOutput: 0,
          stepCount: 0,
          coldCacheCount: 0,
          share: 0,
          hitRate: null,
        };
        map.set(name, cur);
      }
      cur.totalTokens += b.totalTokens;
      cur.totalInput += b.totalInput;
      cur.totalCacheRead += b.totalCacheRead;
      cur.totalUncachedInput += b.totalUncachedInput;
      cur.totalOutput += b.totalOutput;
      cur.stepCount += b.stepCount;
      cur.coldCacheCount += b.coldCacheCount;
      grandTotal += b.totalTokens;
    }
  }
  return Array.from(map.values())
    .map((m) => ({
      ...m,
      share: grandTotal > 0 ? m.totalTokens / grandTotal : 0,
      hitRate: m.totalInput > 0 ? m.totalCacheRead / m.totalInput : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

// ---------- Conversation rows ----------

function convRowHtml(conv: ConversationSummaryItem): string {
  const hasSteps = conv.stepCount > 0 && conv.totalInput > 0;
  const lvl = hasSteps ? rateLevel(conv.overallHitRate) : 'mid';
  const pctStr = hasSteps ? fmtPct(conv.overallHitRate) : '--';
  const vol = fmtM(conv.totalTokens);
  const delTag = conv.deleted ? '<span class="tag tag-del">已删除</span>' : '';
  const showDevTag =
    Boolean(conv.deviceName) && (lastStats?.devices?.length ?? 0) > 1;
  const devTag = showDevTag
    ? `<span class="tag" title="设备: ${escapeHtml(conv.deviceId || conv.deviceName || '')}">${escapeHtml(conv.deviceName || '')}</span>`
    : '';
  const coldTag =
    conv.coldCacheCount > 0 ? `<span class="tag tag-cold">冷 ${conv.coldCacheCount}</span>` : '';
  return `<button class="conv-row" data-conv-id="${escapeHtml(conv.id)}" type="button">
    <div class="conv-main">
      <div class="conv-title" title="${escapeHtml(conv.title)}">${escapeHtml(conv.title)}</div>
      <div class="conv-sub mono">
        <span class="model-tag"><span class="tt-dot" style="background:${getModelColor(normalizeModelName(conv.model))}"></span>${escapeHtml(conv.model || 'unknown')}</span>
        ${devTag}
        <span>${escapeHtml(fmtUtc8Short(conv.updatedAt))} UTC+8</span>
        <span>${conv.stepCount} 步</span>
        ${coldTag}
        ${delTag}
      </div>
    </div>
    <div class="conv-stats mono">
      <div class="conv-stat-col">
        <span class="conv-stat-val">${vol.val}${vol.unit}</span>
        <span class="conv-stat-lbl">输入 ${fmtCompact(conv.totalInput)} · 输出 ${fmtCompact(conv.totalOutput)}</span>
      </div>
      <div class="conv-stat-col">
        <span class="conv-stat-val rate-${lvl}">${pctStr}</span>
        <span class="conv-stat-lbl">缓存命中率</span>
      </div>
    </div>
  </button>`;
}

function bindConvListClick(container: HTMLElement): void {
  container.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('.conv-row[data-conv-id]');
    const convId = row?.dataset.convId;
    if (convId) {
      drillDownToConversation(convId);
    }
  });
}

// ---------- SVG Chart Helpers ----------

function buildSegmentedHitLine(
  coords: Array<{ x: number; y: number } | null>,
): string {
  const pathParts: string[] = [];
  const dots: string[] = [];
  let inSegment = false;

  for (const pt of coords) {
    if (!pt) {
      inSegment = false;
      continue;
    }
    const cmd = inSegment ? 'L' : 'M';
    pathParts.push(`${cmd}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`);
    dots.push(
      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="2.6" class="hit-dot" />`,
    );
    inSegment = true;
  }

  if (!pathParts.length) return '';
  return `<path d="${pathParts.join(' ')}" class="hit-line" />${dots.join('')}`;
}

function buildClampedStackedRects(
  segs: Array<{ v: number; fill: string }>,
  barX: number,
  barW: number,
  padT: number,
  plotH: number,
  yMax: number,
  topRx: string,
  innerRx: string,
): string {
  let cursorY = padT + plotH;
  return segs
    .map((seg, sIdx) => {
      const rawH = (seg.v / yMax) * plotH;
      const gap = sIdx > 0 && rawH > 3 ? 1 : 0;
      const desiredH = sIdx === 0 ? Math.max(1.5, rawH) : Math.max(0.8, rawH - gap);
      const nextY = Math.max(padT, cursorY - rawH);
      const clampedH = Math.max(0.8, Math.min(desiredH, cursorY - padT));
      const rectY = Math.max(padT, cursorY - clampedH);
      cursorY = nextY;
      const rx = sIdx === segs.length - 1 ? topRx : innerRx;
      return `<rect x="${barX.toFixed(1)}" y="${rectY.toFixed(1)}" width="${barW.toFixed(1)}" height="${clampedH.toFixed(1)}" rx="${rx}" fill="${seg.fill}" />`;
    })
    .join('');
}

// ---------- Overview ----------

function renderOverview(stats: CacheStatsResult): void {
  const rawPoints = getWindowPoints(stats);
  const allModels = aggregateModels(rawPoints);
  if (selectedModel && !allModels.some((m) => m.model === selectedModel)) {
    selectedModel = null;
  }
  const activePoints = rawPoints.map((pt) => filterPointByModel(pt, selectedModel));
  currentPoints = activePoints;

  let totalTokens = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalUncached = 0;
  let totalOutput = 0;
  let totalSteps = 0;
  let totalCold = 0;
  for (const pt of activePoints) {
    totalTokens += pt.totalTokens;
    totalInput += pt.totalInput;
    totalCache += pt.totalCacheRead;
    totalUncached += pt.totalUncachedInput;
    totalOutput += pt.totalOutput;
    totalSteps += pt.stepCount;
    totalCold += pt.coldCacheCount;
  }
  const hitRate = totalInput > 0 ? totalCache / totalInput : null;

  // Hero KPI
  const labels = RANGE_LABELS[activeRange];
  const suffix = selectedModel ? ` · ${selectedModel}` : '';
  el.kpiTotalTitle.textContent = labels.kpi + suffix;
  el.trendTitle.textContent = labels.chart + suffix;
  el.modelCardTitle.textContent = labels.model;
  el.clearModelFilter.hidden = !selectedModel;
  el.recentConvTitle.textContent = '区间活跃对话';

  const heroFmt = fmtM(totalTokens);
  el.kpiTotalVal.textContent = heroFmt.val;
  el.kpiTotalUnit.textContent = heroFmt.unit === 'M' ? 'Mtoken' : 'Ktoken';

  // Delta vs prior 7 completed days daily average for Today/24h, daily avg for 7d/30d, weekly avg for 15w
  if (activeRange === 'today' || activeRange === '24h') {
    const prev7 = stats.dailyTrends.slice(-8, -1);
    const baseline = prev7.length > 0 ? prev7 : stats.dailyTrends.slice(-7);
    const avg7 =
      baseline.reduce((sum, d) => sum + d.totalTokens, 0) /
      Math.max(1, baseline.length);
    const pct = avg7 > 0 ? ((totalTokens - avg7) / avg7) * 100 : 0;
    const sign = pct >= 0 ? '+' : '';
    el.kpiTotalDelta.textContent = `${sign}${pct.toFixed(1)}% vs 7日日均`;
  } else if (activeRange === '15w') {
    const weeklyAvg = fmtM(totalTokens / Math.max(1, rawPoints.length));
    el.kpiTotalDelta.textContent = `周均 ${weeklyAvg.val}${weeklyAvg.unit}`;
  } else {
    const daysCount = activeRange === '7d' ? 7 : 30;
    const dailyAvg = fmtM(totalTokens / daysCount);
    el.kpiTotalDelta.textContent = `日均 ${dailyAvg.val}${dailyAvg.unit}`;
  }

  const firstPt = rawPoints[0];
  const lastPt = rawPoints[rawPoints.length - 1];
  const dateCaption =
    activeRange === 'today'
      ? `${stats.todayDate} · 00:00–23:59`
      : activeRange === '24h'
        ? `${firstPt?.title.slice(0, 10) || ''} ${firstPt?.label || ''} ~ ${lastPt?.label || ''}`
        : activeRange === '15w'
          ? `${firstPt?.key.split('~')[0] || ''} ~ ${lastPt?.key.split('~')[1] || ''}`
          : `${firstPt?.key || ''} ~ ${lastPt?.key || ''}`;
  el.kpiTotalDate.textContent = dateCaption;
  el.kpiTotalActivity.textContent = `${fmtExact(totalSteps)} 步调用`;

  // Input KPI
  const inFmt = fmtM(totalInput);
  const inShare = totalTokens > 0 ? (totalInput / totalTokens) * 100 : 0;
  const cachePct = totalInput > 0 ? (totalCache / totalInput) * 100 : 0;
  const uncachedPct = totalInput > 0 ? 100 - cachePct : 0;
  el.kpiInputVal.textContent = inFmt.val;
  el.kpiInputUnit.textContent = inFmt.unit;
  el.kpiInputShare.textContent = `占总量 ${inShare.toFixed(1)}%`;
  el.barCache.style.width = `${cachePct.toFixed(1)}%`;
  el.barUncached.style.width = `${uncachedPct.toFixed(1)}%`;
  el.kpiCacheSub.textContent = `缓存 ${fmtCompact(totalCache)}`;
  el.kpiUncachedSub.textContent = `新增 ${fmtCompact(totalUncached)}`;

  // Output KPI
  const outFmt = fmtM(totalOutput);
  const outShare = totalTokens > 0 ? (totalOutput / totalTokens) * 100 : 0;
  const outAvg = totalSteps > 0 ? totalOutput / totalSteps : 0;
  el.kpiOutputVal.textContent = outFmt.val;
  el.kpiOutputUnit.textContent = outFmt.unit;
  el.kpiOutputShare.textContent = `占总量 ${outShare.toFixed(1)}%`;
  el.barOutput.style.width = `${Math.min(100, outShare * OUTPUT_BAR_SCALE).toFixed(1)}%`;
  el.kpiOutputAvg.textContent = `单步均值 ${fmtCompact(outAvg)}`;

  // Cache Hit KPI
  const lvl = rateLevel(hitRate);
  el.kpiHitVal.textContent = fmtPct(hitRate);
  el.kpiHitVal.className = `kpi-num mono rate-${lvl}`;
  el.kpiHitBadge.textContent = healthText(hitRate);
  el.kpiHitBadge.className = `pill pill-${lvl}`;
  el.kpiHitSaved.textContent = `命中 ${fmtCompact(totalCache)}`;
  el.kpiHitCold.textContent = `冷启动 ${totalCold} 次`;

  renderTrendChart(activePoints, allModels);
  renderModelList(allModels);
  renderRecentConvs(stats);
}

function renderTrendChart(points: NormalizedPoint[], allModels: AggregatedModel[]): void {
  const topModelNames = allModels.slice(0, 6).map((m) => m.model);
  const topSet = new Set(topModelNames);

  if (stackMode === 'composition') {
    el.trendLegend.innerHTML = `
      <span class="legend-item"><span class="legend-swatch" style="background:var(--c-cache)"></span>缓存读入</span>
      <span class="legend-item"><span class="legend-swatch" style="background:var(--c-uncached)"></span>未命中输入</span>
      <span class="legend-item"><span class="legend-swatch" style="background:var(--c-output)"></span>输出</span>
      ${showHitLine ? '<span class="legend-item"><span class="legend-line"></span>缓存命中率</span>' : ''}
    `;
  } else {
    const items = topModelNames
      .map(
        (m) =>
          `<span class="legend-item mono"><span class="legend-swatch" style="background:${getModelColor(m)}"></span>${escapeHtml(m)}</span>`,
      )
      .join('');
    const other =
      allModels.length > 6
        ? `<span class="legend-item"><span class="legend-swatch" style="background:${OTHER_MODEL_COLOR}"></span>其他</span>`
        : '';
    const lineLeg = showHitLine
      ? '<span class="legend-item"><span class="legend-line"></span>缓存命中率</span>'
      : '';
    el.trendLegend.innerHTML = items + other + lineLeg ||
      '<span class="legend-item">当前区间暂无模型数据</span>';
  }

  const maxVal = Math.max(...points.map((p) => p.totalTokens), 0);
  if (!points.length || maxVal <= 0) {
    el.trendChartWrap.innerHTML =
      '<div class="empty-state chart-empty">当前时间区间暂无 Token 消耗记录</div>';
    return;
  }

  const W = Math.max(360, Math.round(el.trendChartWrap.clientWidth || 760));
  const H = Math.max(210, Math.round(el.trendChartWrap.clientHeight || 278));
  const padL = 48;
  const padR = showHitLine ? 40 : 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = Math.max(points.length, 1);
  const slotW = plotW / n;
  const barW = Math.max(6, Math.min(26, slotW * 0.62));
  const yMax = niceMax(maxVal);
  const tickEvery = n <= 7 ? 1 : n <= 15 ? 2 : n <= 24 ? 3 : 5;

  const gridSvg = [0, 0.333, 0.666, 1]
    .map((ratio) => {
      const y = padT + plotH * (1 - ratio);
      const cls = ratio === 0 ? 'axis-line' : 'grid-line';
      const leftLbl = ratio === 0 ? '0' : fmtCompact(yMax * ratio);
      const rightLbl = showHitLine
        ? `<text x="${W - padR + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start" class="axis-text">${Math.round(ratio * 100)}%</text>`
        : '';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="${cls}" />
        <text x="${padL - 7}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${leftLbl}</text>
        ${rightLbl}`;
    })
    .join('');

  const lineCoords: Array<{ x: number; y: number } | null> = [];
  const slotsSvg = points
    .map((pt, i) => {
      const slotX = padL + i * slotW;
      const barX = slotX + (slotW - barW) / 2;
      const cx = slotX + slotW / 2;
      const showTick =
        tickEvery === 1 ||
        i === 0 ||
        i === n - 1 ||
        (i % tickEvery === 0 && n - 1 - i >= 2);
      const xLbl = showTick
        ? `<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" class="axis-text">${escapeHtml(pt.label)}</text>`
        : '';

      if (pt.hitRate !== null && pt.totalTokens > 0) {
        const hy = padT + plotH * (1 - Math.max(0, Math.min(1, pt.hitRate)));
        lineCoords.push({ x: cx, y: hy });
      } else {
        lineCoords.push(null);
      }

      if (pt.totalTokens <= 0) {
        return `<g class="chart-slot" data-idx="${i}">
          <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="slot-bg" />
          <rect x="${barX.toFixed(1)}" y="${(padT + plotH - 2).toFixed(1)}" width="${barW.toFixed(1)}" height="2" rx="1" fill="var(--border-subtle)" />
          ${xLbl}
        </g>`;
      }

      const segs: Array<{ v: number; fill: string }> = [];
      if (stackMode === 'composition') {
        if (pt.totalCacheRead > 0) segs.push({ v: pt.totalCacheRead, fill: 'var(--c-cache)' });
        if (pt.totalUncachedInput > 0) segs.push({ v: pt.totalUncachedInput, fill: 'var(--c-uncached)' });
        if (pt.totalOutput > 0) segs.push({ v: pt.totalOutput, fill: 'var(--c-output)' });
      } else {
        let otherSum = 0;
        for (const mName of topModelNames) {
          const val = pt.models?.[mName]?.totalTokens || 0;
          if (val > 0) segs.push({ v: val, fill: getModelColor(mName) });
        }
        for (const [mName, b] of Object.entries(pt.models || {})) {
          if (!topSet.has(mName) && b.totalTokens > 0) otherSum += b.totalTokens;
        }
        if (otherSum > 0) segs.push({ v: otherSum, fill: OTHER_MODEL_COLOR });
      }

      const segRects = buildClampedStackedRects(
        segs,
        barX,
        barW,
        padT,
        plotH,
        yMax,
        '3',
        '0.8',
      );

      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="slot-bg" />
        ${segRects}
        ${xLbl}
      </g>`;
    })
    .join('');

  const hitLineSvg = showHitLine ? buildSegmentedHitLine(lineCoords) : '';

  el.trendChartWrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" class="svg-chart" role="img" aria-label="Token 消耗趋势图">
    ${gridSvg}
    ${slotsSvg}
    ${hitLineSvg}
  </svg>`;
}

function renderModelList(models: AggregatedModel[]): void {
  if (!models.length) {
    el.modelList.innerHTML = '<div class="empty-state">当前时间区间暂无模型调用记录</div>';
    return;
  }
  const maxTok = Math.max(...models.map((m) => m.totalTokens), 1);
  el.modelList.innerHTML = models
    .map((m) => {
      const color = getModelColor(m.model);
      const lvl = rateLevel(m.hitRate);
      const isSelected = selectedModel === m.model;
      const scaleW = Math.max(4, (m.totalTokens / maxTok) * 100);
      const cW = m.totalTokens > 0 ? (m.totalCacheRead / m.totalTokens) * scaleW : 0;
      const uW = m.totalTokens > 0 ? (m.totalUncachedInput / m.totalTokens) * scaleW : 0;
      const oW = m.totalTokens > 0 ? (m.totalOutput / m.totalTokens) * scaleW : 0;
      const volFmt = fmtM(m.totalTokens);

      return `<button class="model-item ${isSelected ? 'is-selected' : ''}" data-model="${escapeHtml(m.model)}" type="button">
        <div class="model-top">
          <span class="model-id">
            <span class="model-dot" style="background:${color}"></span>
            <span class="model-name mono" title="${escapeHtml(m.model)}">${escapeHtml(m.model)}</span>
            <span class="pill mono">${(m.share * 100).toFixed(1)}%</span>
          </span>
          <span class="model-vol mono">${volFmt.val}${volFmt.unit}</span>
        </div>
        <div class="split-bar">
          <div class="split-seg seg-cache" style="width:${cW.toFixed(2)}%"></div>
          <div class="split-seg seg-uncached" style="width:${uW.toFixed(2)}%"></div>
          <div class="split-seg seg-output" style="width:${oW.toFixed(2)}%"></div>
        </div>
        <div class="model-meta mono">
          <span>输入 ${fmtCompact(m.totalInput)} · 输出 ${fmtCompact(m.totalOutput)}</span>
          <span class="rate-${lvl}">命中 ${fmtPct(m.hitRate)}</span>
        </div>
      </button>`;
    })
    .join('');
}

function renderRecentConvs(stats: CacheStatsResult): void {
  const nowMs = Date.now();
  const maxDays = MAX_RANGE_DAYS[activeRange];
  const weekStartDate = stats.weeklyTrends[0]?.startDate || '';
  let items = stats.conversations.filter((conv) => {
    if (activeRange === '24h') {
      return nowMs - conv.mtimeMs <= 24 * MS_PER_HOUR;
    }
    if (activeRange === '15w' && weekStartDate) {
      return conv.localDate >= weekStartDate;
    }
    return daysAgoOf(conv.localDate, stats.todayDate) <= maxDays;
  });
  if (selectedModel) {
    items = items.filter((conv) => normalizeModelName(conv.model) === selectedModel);
  }
  items = [...items].sort((a, b) => b.totalTokens - a.totalTokens);
  const list = items.slice(0, 5);
  if (!list.length) {
    el.recentConvList.innerHTML = '<div class="empty-state">当前筛选条件下暂无活跃对话</div>';
    return;
  }
  el.recentConvList.innerHTML = list.map(convRowHtml).join('');
}

// ---------- All Conversations ----------

function renderConversations(stats: CacheStatsResult): void {
  const q = searchQuery.trim().toLowerCase();
  let items = stats.conversations.filter((conv) => {
    if (statusFilter === 'active' && conv.deleted) return false;
    if (statusFilter === 'deleted' && !conv.deleted) return false;
    if (q) {
      const hay = `${conv.title} ${conv.model} ${conv.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  items = [...items].sort((a, b) => {
    switch (sortKey) {
      case 'recent':
        return b.mtimeMs - a.mtimeMs;
      case 'rate_desc':
        return b.overallHitRate - a.overallHitRate || b.mtimeMs - a.mtimeMs;
      case 'tokens_desc':
      default:
        return b.totalTokens - a.totalTokens || b.mtimeMs - a.mtimeMs;
    }
  });

  el.convCountPill.textContent = `${items.length} 个对话`;
  const sig = items
    .map((c) => `${c.id}:${c.deleted ? 1 : 0}:${c.totalTokens}:${c.stepCount}:${c.mtimeMs}`)
    .join('|');
  if (sig === lastAllConvSig) return;
  lastAllConvSig = sig;

  if (!items.length) {
    el.allConvList.innerHTML = '<div class="empty-state">未找到匹配的对话记录</div>';
    return;
  }
  el.allConvList.innerHTML = items.map(convRowHtml).join('');
}

// ---------- Step Detail ----------

function syncDetailSelectOptions(stats: CacheStatsResult): void {
  const currentId = selectedConvId || stats.selectedId || '';
  const structuralSig = stats.conversations
    .map((c) => `${c.id}:${c.deleted ? 1 : 0}:${c.title}`)
    .join(',');

  if (structuralSig !== lastConvOptionsSig) {
    lastConvOptionsSig = structuralSig;
    el.detailSelect.innerHTML =
      stats.conversations
        .map(
          (c) =>
            `<option value="${escapeHtml(c.id)}">${escapeHtml(
              `${c.deleted ? '[已删] ' : ''}${c.title} (${fmtCompact(c.totalTokens)})`,
            )}</option>`,
        )
        .join('') || '<option value="">暂无对话记录</option>';
  } else {
    // Update token counts in place without rebuilding <select> so open dropdowns stay intact
    const options = el.detailSelect.options;
    for (let i = 0; i < stats.conversations.length && i < options.length; i += 1) {
      const c = stats.conversations[i];
      const nextText = `${c.deleted ? '[已删] ' : ''}${c.title} (${fmtCompact(c.totalTokens)})`;
      if (options[i].textContent !== nextText) {
        options[i].textContent = nextText;
      }
    }
  }

  if (el.detailSelect.value !== currentId) {
    el.detailSelect.value = currentId;
  }
}

function renderDetail(stats: CacheStatsResult): void {
  syncDetailSelectOptions(stats);
  const { summary, recentSteps } = stats;

  // KPI 1: Conversation total consumption
  const vol = fmtM(summary.totalTokens);
  el.dtModelPill.textContent = summary.model || 'unknown';
  el.dtTotalVal.textContent = vol.val;
  el.dtTotalUnit.textContent = vol.unit;
  el.dtIoSub.textContent = `输入 ${fmtCompact(summary.totalInput)} · 输出 ${fmtCompact(summary.totalOutput)}`;

  // KPI 2: Weighted hit rate
  const hasInput = summary.totalInput > 0;
  const displayHit = hasInput ? summary.overallHitRate : null;
  const lvl = rateLevel(displayHit);
  el.dtHitVal.textContent = fmtPct(displayHit);
  el.dtHitVal.className = `kpi-num mono rate-${lvl}`;
  el.dtHitBadge.textContent = healthText(displayHit);
  el.dtHitBadge.className = `pill pill-${lvl}`;
  const cachePct = hasInput ? (summary.totalCacheRead / summary.totalInput) * 100 : 0;
  el.dtCacheBar.style.width = `${cachePct.toFixed(1)}%`;
  el.dtUncachedBar.style.width = `${(hasInput ? 100 - cachePct : 0).toFixed(1)}%`;

  // KPI 3: Steps & cold starts
  el.dtUpdatedPill.textContent = `${fmtUtc8Short(summary.updatedAt)} UTC+8`;
  el.dtStepsVal.textContent = `${summary.stepCount} 步`;
  el.dtColdSub.textContent = `冷启动 ${summary.coldCacheCount} 次 · Cache Read ${fmtCompact(summary.totalCacheRead)}`;

  // Step chart
  const steps = recentSteps || [];
  if (!steps.length) {
    el.dtChartWrap.innerHTML = '<div class="empty-state chart-empty">该对话暂无逐轮记录</div>';
    if (lastDetailStepsSig !== '__empty__') {
      lastDetailStepsSig = '__empty__';
      el.dtTableBody.innerHTML =
        '<tr><td colspan="8" class="empty-state">暂无逐轮明细</td></tr>';
    }
    return;
  }

  const W = Math.max(360, Math.round(el.dtChartWrap.clientWidth || 900));
  const H = Math.max(180, Math.round(el.dtChartWrap.clientHeight || 220));
  const padL = 46;
  const padR = 38;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const slotW = plotW / steps.length;
  const barW = Math.max(6, Math.min(20, slotW * 0.62));
  const yMax = niceMax(Math.max(...steps.map((s) => s.totalInput + s.outputTokens), 1));

  const gridSvg = [0, 0.5, 1]
    .map((r) => {
      const y = padT + plotH * (1 - r);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="${r === 0 ? 'axis-line' : 'grid-line'}" />
        <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${r === 0 ? '0' : fmtCompact(yMax * r)}</text>
        <text x="${W - padR + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start" class="axis-text">${Math.round(r * 100)}%</text>`;
    })
    .join('');

  const linePts: Array<{ x: number; y: number } | null> = [];
  const barsSvg = steps
    .map((s, i) => {
      const slotX = padL + i * slotW;
      const barX = slotX + (slotW - barW) / 2;
      const cx = slotX + slotW / 2;
      if (s.hitRate !== null && Number.isFinite(s.hitRate)) {
        const hy = padT + plotH * (1 - Math.max(0, Math.min(1, s.hitRate)));
        linePts.push({ x: cx, y: hy });
      } else {
        linePts.push(null);
      }

      const segs = [
        { v: s.cacheRead, fill: 'var(--c-cache)' },
        { v: s.uncachedInput, fill: 'var(--c-uncached)' },
        { v: s.outputTokens, fill: 'var(--c-output)' },
      ].filter((x) => x.v > 0);
      const rects = buildClampedStackedRects(
        segs,
        barX,
        barW,
        padT,
        plotH,
        yMax,
        '2.5',
        '0.5',
      );

      const showX = i === 0 || i === steps.length - 1 || i % Math.max(1, Math.ceil(steps.length / 8)) === 0;
      const xLbl = showX
        ? `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" class="axis-text">#${s.stepIndex}</text>`
        : '';

      return `<g class="chart-slot" data-step-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="slot-bg" />
        ${rects}
        ${xLbl}
      </g>`;
    })
    .join('');

  const hitLineSvg = buildSegmentedHitLine(linePts);
  el.dtChartWrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" class="svg-chart" role="img" aria-label="逐轮 Token 消耗与命中率图">
    ${gridSvg}
    ${barsSvg}
    ${hitLineSvg}
  </svg>`;

  // Step table (latest on top), skip DOM rebuild when unchanged
  const stepsSig = `${stats.selectedId || ''}:${steps.length}:${steps[0].stepIndex}:${steps[steps.length - 1].stepIndex}:${steps[steps.length - 1].totalInput}:${steps[steps.length - 1].outputTokens}`;
  if (stepsSig === lastDetailStepsSig) return;
  lastDetailStepsSig = stepsSig;

  el.dtTableBody.innerHTML = [...steps]
    .reverse()
    .map((s) => {
      const sLvl = rateLevel(s.hitRate);
      const badge =
        s.type === 'CHECKPOINT'
          ? '<span class="tag tag-cp">CP</span>'
          : s.isColdStart
            ? '<span class="tag tag-cold">COLD</span>'
            : '<span class="tag tag-hot">HOT</span>';
      return `<tr class="mono">
        <td>#${s.stepIndex}</td>
        <td>${escapeHtml(fmtUtc8Time(s.createdAt))}</td>
        <td>${badge}</td>
        <td class="rate-${sLvl}">${fmtPct(s.hitRate)}</td>
        <td>${fmtExact(s.cacheRead)}</td>
        <td>${fmtExact(s.uncachedInput)}</td>
        <td>${fmtExact(s.outputTokens)}</td>
        <td class="hide-sm">${fmtExact(s.totalInput + s.outputTokens)}</td>
      </tr>`;
    })
    .join('');
}

// ---------- Global render / navigation ----------

function renderDeviceFilter(stats: CacheStatsResult): void {
  const devices = stats.devices ?? [];
  const syncEnabled = Boolean(stats.sync?.enabled);
  if (!syncEnabled && devices.length <= 1) {
    el.deviceFilter.hidden = true;
    return;
  }
  el.deviceFilter.hidden = false;
  const sig = devices
    .map((d) => `${d.deviceId}:${d.deviceName}:${d.conversationCount}`)
    .join('|');
  if (sig !== lastDevicesSig) {
    lastDevicesSig = sig;
    const opts = [
      `<option value="all">全部设备 (${devices.length})</option>`,
      ...devices.map(
        (d) =>
          `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.deviceName)} (${d.conversationCount})</option>`,
      ),
    ];
    el.deviceFilter.innerHTML = opts.join('');
  }
  if (stats.selectedDeviceId) {
    selectedDeviceId = stats.selectedDeviceId;
  }
  el.deviceFilter.value = selectedDeviceId || 'all';
  if (stats.sync?.lastError) {
    el.deviceFilter.title = `Hub 同步异常: ${stats.sync.lastError}`;
  } else if (stats.sync?.lastPullAt) {
    el.deviceFilter.title = `已连接 Hub (${stats.sync.hubUrl || ''}) · 最近同步 ${fmtUtc8Short(stats.sync.lastPullAt)}`;
  } else if (stats.sync?.hubUrl) {
    el.deviceFilter.title = `Hub: ${stats.sync.hubUrl}`;
  }
}

function renderAll(stats: CacheStatsResult): void {
  hideTooltip();
  lastStats = stats;
  renderDeviceFilter(stats);
  if (stats.requestedNotFound && selectedConvId) {
    selectedConvId = stats.selectedId || '';
    showError('请求的对话不存在，已自动切换至最新活跃对话');
  } else {
    showError(null);
  }
  renderOverview(stats);
  renderConversations(stats);
  renderDetail(stats);
}

function switchTab(tab: TabId): void {
  hideTooltip();
  activeTab = tab;
  el.navTabs.forEach((btn) => {
    const isTarget = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', isTarget);
    btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    btn.tabIndex = isTarget ? 0 : -1;
  });
  (Object.keys(el.panes) as TabId[]).forEach((key) => {
    el.panes[key].hidden = key !== tab;
  });
  el.globalRangeWrap.hidden = tab !== 'overview';
  // Re-render visible chart after unhiding so clientWidth is accurate
  if (lastStats) {
    if (tab === 'overview') {
      renderOverview(lastStats);
    } else if (tab === 'detail') {
      renderDetail(lastStats);
    }
  }
}

function drillDownToConversation(convId: string): void {
  selectedConvId = convId;
  switchTab('detail');
  if (!lastStats || lastStats.selectedId !== convId) {
    // 拉取该对话的 recentSteps（max_steps: 200）
    void refresh();
  } else {
    renderDetail(lastStats);
  }
}

// ---------- Data refresh & polling ----------

const app = new App({ name: 'Cache Hit Monitor', version: APP_VERSION }, {});

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const delay =
    consecutiveErrors > 0
      ? Math.min(POLL_INTERVAL_MS * 2 ** consecutiveErrors, MAX_POLL_BACKOFF_MS)
      : POLL_INTERVAL_MS;
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!document.hidden) {
      void refresh();
    } else {
      scheduleNextPoll();
    }
  }, delay);
}

async function refresh(): Promise<void> {
  if (inFlight) {
    pendingRefresh = true;
    return;
  }
  inFlight = true;
  el.refreshBtn.disabled = true;
  el.refreshBtn.classList.add('is-spinning');
  try {
    const args: Record<string, unknown> = { max_steps: 200 };
    if (selectedConvId) {
      args.conversation_id = selectedConvId;
    }
    if (selectedDeviceId && selectedDeviceId !== 'all') {
      args.device_id = selectedDeviceId;
    }
    const result = await app.callServerTool({
      name: 'get_cache_stats',
      arguments: args,
    });
    if (result.isError) {
      consecutiveErrors += 1;
      const errText =
        result.content
          ?.map((c) => ('text' in c ? c.text : ''))
          .filter(Boolean)
          .join(' ') || '调用 get_cache_stats 失败';
      showError(errText);
      return;
    }
    if (!result.structuredContent) {
      consecutiveErrors += 1;
      showError('返回数据缺少 structuredContent');
      return;
    }
    consecutiveErrors = 0;
    renderAll(result.structuredContent as unknown as CacheStatsResult);
  } catch (err) {
    consecutiveErrors += 1;
    const msg = err instanceof Error ? err.message : String(err);
    showError(`刷新失败: ${msg}`);
  } finally {
    inFlight = false;
    el.refreshBtn.disabled = false;
    el.refreshBtn.classList.remove('is-spinning');
    if (pendingRefresh) {
      pendingRefresh = false;
      void refresh();
    } else {
      scheduleNextPoll();
    }
  }
}

function startSilentPolling(): void {
  scheduleNextPoll();
}

// ---------- Event wiring ----------

el.navTabs.forEach((btn, idx) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as TabId | undefined;
    if (tab) switchTab(tab);
  });
  btn.addEventListener('keydown', (event) => {
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (idx + 1) % el.navTabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + el.navTabs.length) % el.navTabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = el.navTabs.length - 1;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      const target = el.navTabs[nextIdx];
      const tab = target.dataset.tab as TabId | undefined;
      if (tab) {
        switchTab(tab);
        target.focus();
      }
    }
  });
});

el.rangeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const range = btn.dataset.range as RangeKey | undefined;
    if (!range || range === activeRange) return;
    activeRange = range;
    el.rangeButtons.forEach((b) =>
      b.classList.toggle('is-active', b.dataset.range === activeRange),
    );
    if (lastStats) renderOverview(lastStats);
  });
});

el.stackButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: StackMode = btn.dataset.stack === 'model' ? 'model' : 'composition';
    if (mode === stackMode) return;
    stackMode = mode;
    el.stackButtons.forEach((b) =>
      b.classList.toggle('is-active', b.dataset.stack === stackMode),
    );
    if (lastStats) renderOverview(lastStats);
  });
});

el.hitLineToggle.addEventListener('click', () => {
  showHitLine = !showHitLine;
  el.hitLineToggle.classList.toggle('is-on', showHitLine);
  el.hitLineToggle.setAttribute('aria-pressed', String(showHitLine));
  if (lastStats) renderOverview(lastStats);
});

el.clearModelFilter.addEventListener('click', () => {
  selectedModel = null;
  if (lastStats) renderOverview(lastStats);
});

el.modelList.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const item = target?.closest<HTMLElement>('.model-item[data-model]');
  const modelName = item?.dataset.model;
  if (!modelName) return;
  selectedModel = selectedModel === modelName ? null : modelName;
  if (lastStats) renderOverview(lastStats);
});

el.gotoAllConvs.addEventListener('click', () => switchTab('conversations'));
el.btnBackOverview.addEventListener('click', () => switchTab('overview'));

el.convSearch.addEventListener('input', () => {
  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
  }
  searchDebounceTimer = window.setTimeout(() => {
    searchDebounceTimer = null;
    searchQuery = el.convSearch.value;
    if (lastStats) renderConversations(lastStats);
  }, SEARCH_DEBOUNCE_MS);
});

el.convStatus.addEventListener('change', () => {
  statusFilter = el.convStatus.value as StatusFilter;
  if (lastStats) renderConversations(lastStats);
});

el.convSort.addEventListener('change', () => {
  sortKey = el.convSort.value as SortKey;
  if (lastStats) renderConversations(lastStats);
});

el.detailSelect.addEventListener('change', () => {
  const nextId = el.detailSelect.value;
  if (nextId === selectedConvId) return;
  selectedConvId = nextId;
  if (!lastStats || lastStats.selectedId !== nextId) {
    // 拉取该对话的 recentSteps（max_steps: 200）
    void refresh();
  } else {
    renderDetail(lastStats);
  }
});

bindConvListClick(el.recentConvList);
bindConvListClick(el.allConvList);

el.deviceFilter.addEventListener('change', () => {
  selectedDeviceId = el.deviceFilter.value || 'all';
  selectedConvId = '';
  lastAllConvSig = '';
  lastConvOptionsSig = '';
  void refresh();
});

el.refreshBtn.addEventListener('click', () => {
  consecutiveErrors = 0;
  void refresh();
});

el.themeBtn.addEventListener('click', () => {
  const current =
    document.documentElement.getAttribute('data-theme') || getDocumentTheme();
  const next = current === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  document.documentElement.style.colorScheme = next;
  saveUserTheme(next);
});

function handleTrendChartHover(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) {
    hideTooltip();
    return;
  }
  const idx = Number(slot.dataset.idx);
  const point = currentPoints[idx];
  if (Number.isInteger(idx) && point) {
    showTooltip(
      `trend:${idx}:${point.key}:${point.totalTokens}`,
      () => buildPointTooltipHtml(point),
      event.clientX,
      event.clientY,
    );
  }
}

el.trendChartWrap.addEventListener('mousemove', handleTrendChartHover);
el.trendChartWrap.addEventListener('mouseleave', hideTooltip);

function handleStepChartHover(event: MouseEvent): void {
  if (!lastStats) return;
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-step-idx]');
  if (!slot) {
    hideTooltip();
    return;
  }
  const idx = Number(slot.dataset.stepIdx);
  const step = lastStats.recentSteps[idx];
  if (Number.isInteger(idx) && step) {
    showTooltip(
      `step:${idx}:${step.stepIndex}:${step.totalInput}`,
      () => buildStepTooltipHtml(step),
      event.clientX,
      event.clientY,
    );
  }
}

el.dtChartWrap.addEventListener('mousemove', handleStepChartHover);
el.dtChartWrap.addEventListener('mouseleave', hideTooltip);
window.addEventListener('scroll', hideTooltip, { passive: true });

if (typeof ResizeObserver !== 'undefined') {
  let resizeTimer: number | null = null;
  const ro = new ResizeObserver(() => {
    if (!lastStats) return;
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      if (!lastStats) return;
      if (activeTab === 'overview') {
        renderOverview(lastStats);
      } else if (activeTab === 'detail') {
        renderDetail(lastStats);
      }
    }, 100);
  });
  ro.observe(el.trendChartWrap);
  ro.observe(el.dtChartWrap);
}

// ---------- MCP Apps SDK lifecycle (handlers registered before connect) ----------

app.ontoolinput = (params) => {
  const args = params.arguments as Record<string, unknown> | undefined;
  if (args && typeof args.conversation_id === 'string' && args.conversation_id.trim()) {
    selectedConvId = args.conversation_id.trim();
    switchTab('detail');
    void refresh();
  }
};

app.ontoolresult = (result) => {
  if (result.isError) {
    showError('工具返回错误');
    return;
  }
  if (!result.structuredContent) {
    showError('返回数据缺少 structuredContent');
    return;
  }
  consecutiveErrors = 0;
  renderAll(result.structuredContent as unknown as CacheStatsResult);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme && !userThemeOverride) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme && !userThemeOverride) {
      applyDocumentTheme(ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    await refresh();
    startSilentPolling();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showError(`连接宿主失败: ${msg}`);
  }
}

updateClock();
window.setInterval(updateClock, CLOCK_INTERVAL_MS);
void bootstrap();
