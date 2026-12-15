import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  CacheStatsResult,
  ConversationSummaryItem,
  DailyTrendPoint,
  ModelUsageBucket,
  ModelUsageSummary,
  StepMetric,
} from './transcript.js';

type TabId = 'overview' | 'trends' | 'conversations' | 'detail';
type SortKey = 'recent' | 'rate_desc' | 'rate_asc' | 'tokens_desc';
type StatusFilter = 'all' | 'active' | 'deleted';
type TokenChartMode = 'composition' | 'model';
type ModelScope = 'window' | 'all';

const POLL_INTERVAL_MS = 10_000;
const GAUGE_CIRCUMFERENCE = 251.33; // 2 * pi * 40
const MODEL_PALETTE = [
  '#38bdf8',
  '#34d399',
  '#a78bfa',
  '#fbbf24',
  '#f472b6',
  '#fb7185',
  '#2dd4bf',
  '#60a5fa',
];
const OTHER_MODEL_COLOR = '#64748b';

let activeTab: TabId = 'overview';
let trendDays: 7 | 30 | 90 = 30;
let tokenChartMode: TokenChartMode = 'composition';
let modelScope: ModelScope = 'window';
let searchQuery = '';
let statusFilter: StatusFilter = 'all';
let sortKey: SortKey = 'recent';
let selectedConversationId = '';
let inFlight = false;
let lastStats: CacheStatsResult | null = null;
let pollTimer: number | null = null;
let lastConvOptionsSig = '';
let currentTrendWindow: DailyTrendPoint[] = [];
let currentOverviewMiniDays: DailyTrendPoint[] = [];
let activeTrendIdx = -1;
let activeStepIdx = -1;

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return node as T;
}

const el = {
  statusText: byId<HTMLElement>('status-text'),
  refreshBtn: byId<HTMLButtonElement>('refresh-btn'),
  errorBanner: byId<HTMLElement>('error-banner'),
  navTabs: Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-tab')),
  panes: {
    overview: byId<HTMLElement>('view-overview'),
    trends: byId<HTMLElement>('view-trends'),
    conversations: byId<HTMLElement>('view-conversations'),
    detail: byId<HTMLElement>('view-detail'),
  },
  // Overview
  ovTodayArc: byId<SVGCircleElement>('ov-today-arc'),
  ovTodayPct: byId<HTMLElement>('ov-today-pct'),
  ovTodayDelta: byId<HTMLElement>('ov-today-delta'),
  ovTodaySub: byId<HTMLElement>('ov-today-sub'),
  ovTodayTotal: byId<HTMLElement>('ov-today-total'),
  ovTodayCache: byId<HTMLElement>('ov-today-cache'),
  ovTodayUncached: byId<HTMLElement>('ov-today-uncached'),
  ovTodaySteps: byId<HTMLElement>('ov-today-steps'),
  ovActiveBadge: byId<HTMLElement>('ov-active-badge'),
  ovActiveTitle: byId<HTMLElement>('ov-active-title'),
  ovActiveRate: byId<HTMLElement>('ov-active-rate'),
  ovActiveLatest: byId<HTMLElement>('ov-active-latest'),
  ovActiveBar: byId<HTMLElement>('ov-active-bar'),
  ovActiveMeta: byId<HTMLElement>('ov-active-meta'),
  ovGotoDetail: byId<HTMLButtonElement>('ov-goto-detail'),
  ovGlobalConvs: byId<HTMLElement>('ov-global-convs'),
  ovGlobalRate: byId<HTMLElement>('ov-global-rate'),
  ovGlobalSteps: byId<HTMLElement>('ov-global-steps'),
  ovGlobalCacheBar: byId<HTMLElement>('ov-global-cache-bar'),
  ovGlobalUncachedBar: byId<HTMLElement>('ov-global-uncached-bar'),
  ovGlobalTokens: byId<HTMLElement>('ov-global-tokens'),
  ovPeriodSummary: byId<HTMLElement>('ov-period-summary'),
  ovGotoTrends: byId<HTMLButtonElement>('ov-goto-trends'),
  ovMiniChart: byId<HTMLElement>('ov-mini-chart'),
  ovGotoModels: byId<HTMLButtonElement>('ov-goto-models'),
  ovModelList: byId<HTMLElement>('ov-model-list'),
  ovGotoConvs: byId<HTMLButtonElement>('ov-goto-convs'),
  ovRecentConvs: byId<HTMLElement>('ov-recent-convs'),
  // Trends
  dayButtons: Array.from(
    document.querySelectorAll<HTMLButtonElement>('#view-trends .seg-btn[data-days]'),
  ),
  tokenModeButtons: Array.from(
    document.querySelectorAll<HTMLButtonElement>('#view-trends .token-mode-btn'),
  ),
  modelScopeButtons: Array.from(
    document.querySelectorAll<HTMLButtonElement>('#view-trends .model-scope-btn'),
  ),
  trKpiTotalTokens: byId<HTMLElement>('tr-kpi-total-tokens'),
  trKpiTotalSub: byId<HTMLElement>('tr-kpi-total-sub'),
  trKpiRate: byId<HTMLElement>('tr-kpi-rate'),
  trKpiRange: byId<HTMLElement>('tr-kpi-range'),
  trKpiDays: byId<HTMLElement>('tr-kpi-days'),
  trKpiSteps: byId<HTMLElement>('tr-kpi-steps'),
  trKpiBest: byId<HTMLElement>('tr-kpi-best'),
  trKpiBestDate: byId<HTMLElement>('tr-kpi-best-date'),
  trKpiCache: byId<HTMLElement>('tr-kpi-cache'),
  trKpiUncached: byId<HTMLElement>('tr-kpi-uncached'),
  trKpiPeak: byId<HTMLElement>('tr-kpi-peak'),
  trKpiPeakDate: byId<HTMLElement>('tr-kpi-peak-date'),
  trTokenLegend: byId<HTMLElement>('tr-token-legend'),
  trTokenChartContainer: byId<HTMLElement>('tr-token-chart-container'),
  trInspector: byId<HTMLElement>('tr-inspector'),
  trChartContainer: byId<HTMLElement>('tr-chart-container'),
  trModelBars: byId<HTMLElement>('tr-model-bars'),
  trModelTableBody: byId<HTMLElement>('tr-model-table-body'),
  trTableBody: byId<HTMLElement>('tr-table-body'),
  chartTooltip: byId<HTMLElement>('chart-tooltip'),
  // Conversations
  convSearch: byId<HTMLInputElement>('conv-search'),
  convStatusFilter: byId<HTMLSelectElement>('conv-status-filter'),
  convSort: byId<HTMLSelectElement>('conv-sort'),
  convCount: byId<HTMLElement>('conv-count'),
  convAllList: byId<HTMLElement>('conv-all-list'),
  // Detail
  detailConvSelect: byId<HTMLSelectElement>('detail-conv-select'),
  dtDeletedBadge: byId<HTMLElement>('dt-deleted-badge'),
  btnAutoFollow: byId<HTMLButtonElement>('btn-auto-follow'),
  dtOverallRate: byId<HTMLElement>('dt-overall-rate'),
  dtCacheBar: byId<HTMLElement>('dt-cache-bar'),
  dtUncachedBar: byId<HTMLElement>('dt-uncached-bar'),
  dtOverallSub: byId<HTMLElement>('dt-overall-sub'),
  dtLatestBadge: byId<HTMLElement>('dt-latest-badge'),
  dtLatestRate: byId<HTMLElement>('dt-latest-rate'),
  dtLatestSub: byId<HTMLElement>('dt-latest-sub'),
  dtTokCache: byId<HTMLElement>('dt-tok-cache'),
  dtTokUncached: byId<HTMLElement>('dt-tok-uncached'),
  dtTokOutput: byId<HTMLElement>('dt-tok-output'),
  dtTokSteps: byId<HTMLElement>('dt-tok-steps'),
  dtChartCaption: byId<HTMLElement>('dt-chart-caption'),
  dtInspector: byId<HTMLElement>('dt-inspector'),
  dtChartContainer: byId<HTMLElement>('dt-chart-container'),
  dtStepsBody: byId<HTMLElement>('dt-steps-body'),
};

function showError(message: string | null): void {
  if (!message) {
    el.errorBanner.hidden = true;
    el.errorBanner.textContent = '';
  } else {
    el.errorBanner.hidden = false;
    el.errorBanner.textContent = message;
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

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return '--';
  }
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtNum(val: number): string {
  if (!Number.isFinite(val)) return '0';
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return Math.round(val).toLocaleString();
}

function fmtExact(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Math.round(val).toLocaleString();
}

function fmtTime(iso: string): string {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function fmtShortDateTime(iso: string): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function rateLevel(rate: number | null | undefined): 'high' | 'mid' | 'low' | 'none' {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return 'none';
  }
  if (rate >= 0.7) return 'high';
  if (rate >= 0.3) return 'mid';
  return 'low';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getModelColor(model: string): string {
  if (!model || model === '其他') return OTHER_MODEL_COLOR;
  let hash = 0;
  for (let i = 0; i < model.length; i += 1) {
    hash = (hash * 31 + model.charCodeAt(i)) >>> 0;
  }
  return MODEL_PALETTE[hash % MODEL_PALETTE.length];
}

function niceAxisMax(rawMax: number): number {
  if (rawMax <= 0) return 1000;
  const exp = Math.floor(Math.log10(rawMax));
  const pow = 10 ** exp;
  const norm = rawMax / pow;
  if (norm <= 1.2) return 1.2 * pow;
  if (norm <= 1.5) return 1.5 * pow;
  if (norm <= 2) return 2 * pow;
  if (norm <= 2.5) return 2.5 * pow;
  if (norm <= 3) return 3 * pow;
  if (norm <= 4) return 4 * pow;
  if (norm <= 5) return 5 * pow;
  if (norm <= 6) return 6 * pow;
  if (norm <= 8) return 8 * pow;
  return 10 * pow;
}

function positionTooltip(clientX: number, clientY: number): void {
  const tip = el.chartTooltip;
  if (tip.hidden) return;
  const margin = 12;
  const offset = 14;
  const rect = tip.getBoundingClientRect();
  let left = clientX + offset;
  let top = clientY + offset;
  if (left + rect.width + margin > window.innerWidth) {
    left = Math.max(margin, clientX - rect.width - offset);
  }
  if (top + rect.height + margin > window.innerHeight) {
    top = Math.max(margin, clientY - rect.height - offset);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showTooltip(html: string, clientX: number, clientY: number): void {
  const tip = el.chartTooltip;
  tip.innerHTML = html;
  tip.hidden = false;
  positionTooltip(clientX, clientY);
}

function hideTooltip(): void {
  el.chartTooltip.hidden = true;
}

function buildDayTooltipHtml(point: DailyTrendPoint): string {
  if (point.stepCount === 0 && point.totalTokens === 0) {
    return `<div class="tt-header"><span class="tt-title">${escapeHtml(point.date)}</span><span class="badge">无调用</span></div>
      <div class="tt-grid"><div class="tt-row"><span class="tt-label">模型调用</span><span class="tt-val">0 步</span></div></div>`;
  }
  const lvl = rateLevel(point.hitRate);
  const modelsList = Object.entries(point.models || {})
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
    .slice(0, 4);
  const modelsHtml =
    modelsList.length > 0
      ? `<div class="tt-divider"></div>
        <div class="tt-section-label">按模型分布</div>
        <div class="tt-models">
          ${modelsList
            .map(([name, m]) => {
              const mHit = m.totalInput > 0 ? m.totalCacheRead / m.totalInput : null;
              return `<div class="tt-row">
                <span class="tt-label"><span class="tt-dot" style="background:${getModelColor(name)}"></span>${escapeHtml(name)}</span>
                <span class="tt-val">${fmtNum(m.totalTokens)} (${fmtPct(mHit)})</span>
              </div>`;
            })
            .join('')}
        </div>`
      : '';
  return `<div class="tt-header">
      <span class="tt-title">${escapeHtml(point.date)}</span>
      <span class="tt-val rate-${lvl}">命中率 ${fmtPct(point.hitRate)}</span>
    </div>
    <div class="tt-grid">
      <div class="tt-row"><span class="tt-label">总 Token</span><span class="tt-val">${fmtExact(point.totalTokens)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-success)"></span>Cache Read</span><span class="tt-val">${fmtExact(point.totalCacheRead)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-warning)"></span>Uncached Input</span><span class="tt-val">${fmtExact(point.totalUncachedInput)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-output)"></span>Output</span><span class="tt-val">${fmtExact(point.totalOutput)}</span></div>
      <div class="tt-row"><span class="tt-label">活跃情况</span><span class="tt-val">${point.conversationCount} 对话 · ${point.stepCount} 步 (冷 ${point.coldCacheCount})</span></div>
    </div>
    ${modelsHtml}`;
}

function buildStepTooltipHtml(step: StepMetric): string {
  const lvl = rateLevel(step.hitRate);
  const totalTok = step.totalInput + step.outputTokens;
  const statusTag =
    step.type === 'CHECKPOINT'
      ? '<span class="tag tag-cp">Checkpoint</span>'
      : step.isColdStart
        ? '<span class="tag tag-cold">冷启动</span>'
        : '<span class="tag tag-step">热缓存</span>';
  return `<div class="tt-header">
      <span class="tt-title">#${step.stepIndex} · ${escapeHtml(fmtTime(step.createdAt))}</span>
      <span class="tt-val rate-${lvl}">${fmtPct(step.hitRate)}</span>
    </div>
    <div class="tt-grid">
      <div class="tt-row"><span class="tt-label">模型</span><span class="tt-val">${escapeHtml(step.model || 'unknown')}</span></div>
      <div class="tt-row"><span class="tt-label">类型</span><span class="tt-val">${escapeHtml(step.type)} ${statusTag}</span></div>
      <div class="tt-row"><span class="tt-label">总 Token</span><span class="tt-val">${fmtExact(totalTok)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-success)"></span>Cache Read</span><span class="tt-val">${fmtExact(step.cacheRead)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-warning)"></span>Uncached Input</span><span class="tt-val">${fmtExact(step.uncachedInput)}</span></div>
      <div class="tt-row"><span class="tt-label"><span class="tt-dot" style="background:var(--c-output)"></span>Output</span><span class="tt-val">${fmtExact(step.outputTokens)}</span></div>
    </div>`;
}

function computeWindowModelUsage(points: DailyTrendPoint[]): ModelUsageSummary[] {
  const agg = new Map<string, ModelUsageBucket>();
  let grandTotal = 0;
  for (const day of points) {
    for (const [model, bucket] of Object.entries(day.models || {})) {
      let cur = agg.get(model);
      if (!cur) {
        cur = {
          totalTokens: 0,
          totalInput: 0,
          totalCacheRead: 0,
          totalUncachedInput: 0,
          totalOutput: 0,
          stepCount: 0,
          coldCacheCount: 0,
        };
        agg.set(model, cur);
      }
      cur.totalTokens += bucket.totalTokens;
      cur.totalInput += bucket.totalInput;
      cur.totalCacheRead += bucket.totalCacheRead;
      cur.totalUncachedInput += bucket.totalUncachedInput;
      cur.totalOutput += bucket.totalOutput;
      cur.stepCount += bucket.stepCount;
      cur.coldCacheCount += bucket.coldCacheCount;
      grandTotal += bucket.totalTokens;
    }
  }
  return Array.from(agg.entries())
    .map(([model, b]) => ({
      model,
      totalTokens: b.totalTokens,
      totalInput: b.totalInput,
      totalCacheRead: b.totalCacheRead,
      totalUncachedInput: b.totalUncachedInput,
      totalOutput: b.totalOutput,
      hitRate: b.totalInput > 0 ? b.totalCacheRead / b.totalInput : 0,
      shareOfTotalTokens: grandTotal > 0 ? b.totalTokens / grandTotal : 0,
      stepCount: b.stepCount,
      coldCacheCount: b.coldCacheCount,
      conversationCount: 0,
      lastUsedAt: '',
    }))
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.stepCount - a.stepCount ||
        a.model.localeCompare(b.model),
    );
}

function renderModelBarsHtml(models: ModelUsageSummary[], limit = 0): string {
  const items = limit > 0 ? models.slice(0, limit) : models;
  if (!items.length) {
    return '<div class="empty-box">暂无按模型消耗记录</div>';
  }
  const maxTok = Math.max(...items.map((m) => m.totalTokens), 1);
  return items
    .map((m) => {
      const lvl = rateLevel(m.hitRate);
      const color = getModelColor(m.model);
      const sharePct = (m.shareOfTotalTokens * 100).toFixed(1);
      const scaleWidth = Math.max(2, (m.totalTokens / maxTok) * 100);
      const cShare = m.totalTokens > 0 ? (m.totalCacheRead / m.totalTokens) * scaleWidth : 0;
      const uShare = m.totalTokens > 0 ? (m.totalUncachedInput / m.totalTokens) * scaleWidth : 0;
      const oShare = m.totalTokens > 0 ? (m.totalOutput / m.totalTokens) * scaleWidth : 0;
      return `<div class="model-row">
        <div class="model-row-top">
          <span class="model-name-wrap">
            <span class="model-dot" style="background: ${color}"></span>
            <span class="model-name" title="${escapeHtml(m.model)}">${escapeHtml(m.model)}</span>
            <span class="badge">${sharePct}%</span>
          </span>
          <span class="model-meta-right mono-num">
            <span><strong>${fmtNum(m.totalTokens)}</strong> tok</span>
            <span class="rate-${lvl}">命中 ${fmtPct(m.hitRate)}</span>
            <span style="color: var(--text-tertiary)">${fmtExact(m.stepCount)} 步</span>
          </span>
        </div>
        <div class="stacked-bar" title="Cache ${fmtNum(m.totalCacheRead)} | Uncached ${fmtNum(m.totalUncachedInput)} | Output ${fmtNum(m.totalOutput)}">
          <div class="stacked-cache" style="width: ${cShare.toFixed(2)}%"></div>
          <div class="stacked-uncached" style="width: ${uShare.toFixed(2)}%"></div>
          <div class="stacked-output" style="width: ${oShare.toFixed(2)}%"></div>
        </div>
      </div>`;
    })
    .join('');
}

function stepBadgeInfo(step: StepMetric | null): { text: string; cls: string } {
  if (!step) return { text: '无数据', cls: 'badge' };
  if (step.type === 'CHECKPOINT') {
    return { text: 'Checkpoint', cls: 'badge badge-cp' };
  }
  if (step.isColdStart || (step.cacheRead === 0 && step.uncachedInput > 0)) {
    return { text: '冷启动 / 未命中', cls: 'badge badge-cold' };
  }
  if (step.hitRate >= 0.7) {
    return { text: '热缓存', cls: 'badge badge-hot' };
  }
  return { text: '部分命中', cls: 'badge badge-mid' };
}

function renderConvRowsHtml(items: ConversationSummaryItem[]): string {
  if (!items.length) {
    return '<div class="empty-box">暂无匹配的对话记录</div>';
  }
  return items
    .map((conv) => {
      const hasSteps = conv.stepCount > 0 && conv.totalInput > 0;
      const lvl = hasSteps ? rateLevel(conv.overallHitRate) : 'none';
      const pctStr = hasSteps ? fmtPct(conv.overallHitRate) : '--';
      const pctWidth = hasSteps
        ? Math.max(2, Math.min(100, conv.overallHitRate * 100)).toFixed(1)
        : '0';
      const coldTag =
        conv.coldCacheCount > 0
          ? `<span class="tag tag-cold">冷 ${conv.coldCacheCount}</span>`
          : '';
      const deletedTag = conv.deleted
        ? '<span class="tag tag-archived">已删除 · 已保留</span>'
        : '';
      return `<button class="conv-row" type="button" data-conv-id="${escapeHtml(conv.id)}">
        <div class="conv-row-main">
          <div class="conv-row-title" title="${escapeHtml(conv.title)}">${escapeHtml(conv.title)}</div>
          <div class="conv-row-meta">
            <span class="chip">${escapeHtml(conv.model || 'unknown')}</span>
            <span>${escapeHtml(fmtShortDateTime(conv.updatedAt))}</span>
            <span>${conv.stepCount} 步</span>
            ${coldTag}
            ${deletedTag}
          </div>
        </div>
        <div class="conv-row-right">
          <span class="conv-row-rate rate-${lvl}">${pctStr}</span>
          <div class="mini-bar-track">
            <div class="mini-bar-fill fill-${lvl}" style="width: ${pctWidth}%"></div>
          </div>
          <span class="conv-row-tokens">${fmtNum(conv.totalCacheRead)} / ${fmtNum(conv.totalInput)}</span>
        </div>
      </button>`;
    })
    .join('');
}

function renderOverview(stats: CacheStatsResult): void {
  const { todaySummary, periodSummary, globalSummary, summary, latestStep } =
    stats;

  // 1. Today Hero Gauge
  const hasToday = todaySummary.stepCount > 0 && todaySummary.hitRate !== null;
  const todayRate = hasToday ? todaySummary.hitRate! : 0;
  const todayLvl = hasToday ? rateLevel(todayRate) : 'none';

  el.ovTodayPct.textContent = hasToday ? fmtPct(todayRate) : '--';
  el.ovTodayPct.className = `gauge-pct rate-${todayLvl}`;
  const dashOffset = hasToday
    ? GAUGE_CIRCUMFERENCE * (1 - Math.max(0, Math.min(1, todayRate)))
    : GAUGE_CIRCUMFERENCE;
  el.ovTodayArc.setAttribute('stroke-dashoffset', dashOffset.toFixed(2));
  el.ovTodayArc.setAttribute('class', `gauge-arc arc-${todayLvl}`);

  if (!hasToday) {
    el.ovTodayDelta.textContent = '今日暂无调用';
    el.ovTodayDelta.className = 'badge';
  } else if (periodSummary.last30dHitRate !== null) {
    const diff = (todayRate - periodSummary.last30dHitRate) * 100;
    const sign = diff >= 0 ? '+' : '';
    el.ovTodayDelta.textContent = `${sign}${diff.toFixed(1)}% vs 30日均值`;
    el.ovTodayDelta.className =
      diff >= -0.5 ? 'badge badge-hot' : 'badge badge-mid';
  } else {
    el.ovTodayDelta.textContent = `今日 ${todaySummary.stepCount} 步`;
    el.ovTodayDelta.className = 'badge badge-hot';
  }

  el.ovTodaySub.textContent = `${stats.todayDate} · ${todaySummary.conversationCount} 个活跃对话 · 共 ${fmtNum(todaySummary.totalInput)} 输入 Token`;
  el.ovTodayTotal.textContent = fmtNum(todaySummary.totalTokens);
  el.ovTodayTotal.title = `${fmtExact(todaySummary.totalTokens)} total tokens`;
  el.ovTodayCache.textContent = fmtNum(todaySummary.totalCacheRead);
  el.ovTodayUncached.textContent = fmtNum(todaySummary.totalUncachedInput);
  el.ovTodaySteps.textContent = `${fmtNum(todaySummary.totalOutput)} / ${todaySummary.stepCount}步`;

  // 2. Active conversation card
  const badge = stepBadgeInfo(latestStep);
  el.ovActiveBadge.textContent = badge.text;
  el.ovActiveBadge.className = badge.cls;
  el.ovActiveTitle.textContent = stats.selectedTitle;
  el.ovActiveTitle.title = stats.selectedTitle;

  const hasActive = stats.selectedId && summary.stepCount > 0;
  const activeLvl = hasActive ? rateLevel(summary.overallHitRate) : 'none';
  el.ovActiveRate.textContent = hasActive ? fmtPct(summary.overallHitRate) : '--';
  el.ovActiveRate.className = `kpi-big rate-${activeLvl}`;
  el.ovActiveLatest.textContent = latestStep
    ? `最新 #${latestStep.stepIndex}: ${fmtPct(latestStep.hitRate)}`
    : '最新步: --';
  el.ovActiveBar.style.width = hasActive
    ? `${Math.max(0, Math.min(100, summary.overallHitRate * 100)).toFixed(1)}%`
    : '0%';
  el.ovActiveBar.className = `progress-fill fill-${activeLvl}`;
  el.ovActiveMeta.textContent = `${summary.model} · ${summary.stepCount} 步 · 总计 ${fmtNum(summary.totalTokens)} tok`;

  // 3. Global summary card
  const globalLvl =
    globalSummary.totalInput > 0
      ? rateLevel(globalSummary.overallHitRate)
      : 'none';
  el.ovGlobalConvs.textContent =
    globalSummary.deletedConversations > 0
      ? `${globalSummary.totalConversations} 个对话 (含 ${globalSummary.deletedConversations} 已删)`
      : `${globalSummary.totalConversations} 个对话`;
  el.ovGlobalRate.textContent =
    globalSummary.totalInput > 0 ? fmtPct(globalSummary.overallHitRate) : '--';
  el.ovGlobalRate.className = `kpi-big rate-${globalLvl}`;
  el.ovGlobalSteps.textContent = `总计 ${fmtExact(globalSummary.totalSteps)} 步`;

  const cacheShare =
    globalSummary.totalInput > 0
      ? (globalSummary.totalCacheRead / globalSummary.totalInput) * 100
      : 0;
  const uncachedShare =
    globalSummary.totalInput > 0 ? Math.max(0, 100 - cacheShare) : 0;
  el.ovGlobalCacheBar.style.width = `${cacheShare.toFixed(1)}%`;
  el.ovGlobalUncachedBar.style.width = `${uncachedShare.toFixed(1)}%`;
  el.ovGlobalTokens.textContent = `Total ${fmtNum(globalSummary.totalTokens)} (Cache ${fmtNum(globalSummary.totalCacheRead)} · Out ${fmtNum(globalSummary.totalOutput)})`;
  el.ovPeriodSummary.textContent = `7日 ${fmtPct(periodSummary.last7dHitRate)} · 30日 ${fmtPct(periodSummary.last30dHitRate)}`;

  // 4. Mini 14-day bar chart (with hover floating tooltip)
  const miniDays = stats.dailyTrends.slice(-14);
  currentOverviewMiniDays = miniDays;
  const w = 880;
  const h = 132;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const slotW = plotW / Math.max(miniDays.length, 1);
  const barW = Math.max(14, Math.min(36, slotW * 0.65));

  const miniGrid = [0, 0.5, 1]
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" class="${cls}" />
        <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${Math.round(p * 100)}%</text>`;
    })
    .join('');

  const miniBars = miniDays
    .map((d, i) => {
      const slotX = padL + i * slotW;
      const x = slotX + (slotW - barW) / 2;
      const hasData = d.stepCount > 0 && d.hitRate !== null;
      const lvl = hasData ? rateLevel(d.hitRate) : 'empty';
      const barH = hasData ? Math.max(4, d.hitRate! * plotH) : 3;
      const y = padT + (plotH - barH);
      const showDate = i === 0 || i === miniDays.length - 1 || i % 2 === 0;
      const dateLbl = showDate
        ? `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 5}" text-anchor="middle" class="axis-text">${d.date.slice(5)}</text>`
        : '';
      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" class="bar-${lvl}" />
        ${dateLbl}
      </g>`;
    })
    .join('');

  el.ovMiniChart.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="svg-chart" style="height: 132px" role="img" aria-label="近14天趋势">${miniGrid}${miniBars}</svg>`;

  // 5. Top models distribution card
  el.ovModelList.innerHTML = renderModelBarsHtml(stats.modelUsage, 4);

  // 6. Recent active top 5 conversations
  el.ovRecentConvs.innerHTML = renderConvRowsHtml(
    stats.conversations.slice(0, 5),
  );
  el.ovGotoConvs.textContent = `查看全部 ${stats.conversations.length} 个对话 →`;
}

function updateTrendInspector(idx: number): void {
  const point = currentTrendWindow[idx];
  if (!point) {
    el.trInspector.textContent = '当前窗口暂无活跃数据';
    return;
  }
  activeTrendIdx = idx;
  const slots = el.trChartContainer.querySelectorAll('.chart-slot');
  slots.forEach((node) => {
    const slotIdx = Number((node as HTMLElement).dataset.idx);
    node.classList.toggle('is-active', slotIdx === idx);
  });

  if (point.stepCount === 0 || point.hitRate === null) {
    el.trInspector.innerHTML = `<span class="mono-num"><strong>${escapeHtml(point.date)}</strong></span><span>当日无模型调用</span>`;
    return;
  }

  const lvl = rateLevel(point.hitRate);
  el.trInspector.innerHTML = `
    <span><strong class="mono-num">${escapeHtml(point.date)}</strong> · 命中率 <strong class="mono-num rate-${lvl}">${fmtPct(point.hitRate)}</strong></span>
    <span class="mono-num">${point.conversationCount} 对话 · ${point.stepCount} 步 (冷 ${point.coldCacheCount}) · Cache ${fmtNum(point.totalCacheRead)} / ${fmtNum(point.totalInput)}</span>
  `;
}

function renderTokenTrendChart(
  slice: DailyTrendPoint[],
  windowModels: ModelUsageSummary[],
): void {
  const width = 960;
  const height = 280;
  const padL = 52;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = slice.length;
  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(4, Math.min(26, slotW * 0.68));

  const maxDayTokens = Math.max(...slice.map((d) => d.totalTokens), 0);
  const yMax = niceAxisMax(maxDayTokens);
  const tickStep = n <= 7 ? 1 : n <= 30 ? 4 : 10;

  if (tokenChartMode === 'composition') {
    el.trTokenLegend.innerHTML = `
      <span class="legend-item"><span class="legend-swatch" style="background: var(--c-success)"></span>Cache Read</span>
      <span class="legend-item"><span class="legend-swatch" style="background: var(--c-warning)"></span>Uncached Input</span>
      <span class="legend-item"><span class="legend-swatch" style="background: var(--c-output)"></span>Output</span>
    `;
  } else {
    const topModels = windowModels.slice(0, 6).map((m) => m.model);
    const hasOthers = windowModels.length > 6;
    const legendItems = topModels
      .map(
        (name) =>
          `<span class="legend-item"><span class="legend-swatch" style="background: ${getModelColor(name)}"></span><span class="mono-num">${escapeHtml(name)}</span></span>`,
      )
      .join('');
    const otherLegend = hasOthers
      ? `<span class="legend-item"><span class="legend-swatch" style="background: ${OTHER_MODEL_COLOR}"></span>其他</span>`
      : '';
    el.trTokenLegend.innerHTML =
      legendItems + otherLegend ||
      '<span class="kpi-sub">当前区间暂无模型数据</span>';
  }

  const gridSvg = [0, 0.25, 0.5, 0.75, 1]
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      const val = yMax * p;
      const lbl = p === 0 ? '0' : fmtNum(val);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="${cls}" />
        <text x="${padL - 7}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${lbl}</text>`;
    })
    .join('');

  const topModelNames = windowModels.slice(0, 6).map((m) => m.model);
  const topModelSet = new Set(topModelNames);

  const slotsSvg = slice
    .map((d, i) => {
      const slotX = padL + i * slotW;
      const barX = slotX + (slotW - barW) / 2;
      const cx = slotX + slotW / 2;
      const showTick =
        i === 0 || i === n - 1 || (i % tickStep === 0 && n - 1 - i >= 2);
      const xLabel = showTick
        ? `<text x="${cx.toFixed(1)}" y="${height - 7}" text-anchor="middle" class="axis-text">${d.date.slice(5)}</text>`
        : '';

      if (d.totalTokens <= 0) {
        const yEmpty = padT + plotH - 2;
        return `<g class="chart-slot" data-idx="${i}">
          <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
          <rect x="${barX.toFixed(1)}" y="${yEmpty.toFixed(1)}" width="${barW.toFixed(1)}" height="2" rx="1" class="bar-empty" />
          ${xLabel}
        </g>`;
      }

      const segments: Array<{ value: number; fill: string; opacity?: string }> = [];
      if (tokenChartMode === 'composition') {
        if (d.totalCacheRead > 0) {
          segments.push({ value: d.totalCacheRead, fill: 'var(--c-success)' });
        }
        if (d.totalUncachedInput > 0) {
          segments.push({
            value: d.totalUncachedInput,
            fill: 'var(--c-warning)',
            opacity: '0.88',
          });
        }
        if (d.totalOutput > 0) {
          segments.push({
            value: d.totalOutput,
            fill: 'var(--c-output)',
            opacity: '0.9',
          });
        }
      } else {
        let otherTokens = 0;
        for (const mName of topModelNames) {
          const val = d.models?.[mName]?.totalTokens ?? 0;
          if (val > 0) {
            segments.push({ value: val, fill: getModelColor(mName) });
          }
        }
        for (const [mName, bucket] of Object.entries(d.models || {})) {
          if (!topModelSet.has(mName) && bucket.totalTokens > 0) {
            otherTokens += bucket.totalTokens;
          }
        }
        if (otherTokens > 0) {
          segments.push({ value: otherTokens, fill: OTHER_MODEL_COLOR });
        }
      }

      let cursorY = padT + plotH;
      const segRects = segments
        .map((seg, sIdx) => {
          const segH = Math.max(1.5, (seg.value / yMax) * plotH);
          cursorY -= segH;
          const op = seg.opacity ? ` opacity="${seg.opacity}"` : '';
          const rx = sIdx === segments.length - 1 ? ' rx="2"' : '';
          return `<rect x="${barX.toFixed(1)}" y="${cursorY.toFixed(1)}" width="${barW.toFixed(1)}" height="${segH.toFixed(1)}" fill="${seg.fill}"${op}${rx} />`;
        })
        .join('');

      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
        ${segRects}
        ${xLabel}
      </g>`;
    })
    .join('');

  el.trTokenChartContainer.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="svg-chart" style="height: 280px" role="img" aria-label="每日总 Token 消耗堆叠趋势图">
    ${gridSvg}
    ${slotsSvg}
  </svg>`;
}

function renderTrends(stats: CacheStatsResult): void {
  const slice = stats.dailyTrends.slice(-trendDays);
  currentTrendWindow = slice;
  const windowModels = computeWindowModelUsage(slice);

  let totalTokens = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalUncached = 0;
  let totalOutput = 0;
  let totalSteps = 0;
  let activeDays = 0;
  let bestDay: DailyTrendPoint | null = null;
  let peakDay: DailyTrendPoint | null = null;
  let lastActiveIdx = -1;

  slice.forEach((d, idx) => {
    totalTokens += d.totalTokens;
    totalInput += d.totalInput;
    totalCacheRead += d.totalCacheRead;
    totalUncached += d.totalUncachedInput;
    totalOutput += d.totalOutput;
    totalSteps += d.stepCount;
    if (d.stepCount > 0 && d.hitRate !== null) {
      activeDays += 1;
      lastActiveIdx = idx;
      if (!bestDay || d.hitRate > (bestDay.hitRate ?? -1)) {
        bestDay = d;
      }
    }
    if (d.totalTokens > 0 && (!peakDay || d.totalTokens > peakDay.totalTokens)) {
      peakDay = d;
    }
  });

  const windowRate = totalInput > 0 ? totalCacheRead / totalInput : null;
  const winLvl = rateLevel(windowRate);

  el.trKpiTotalTokens.textContent = fmtNum(totalTokens);
  el.trKpiTotalTokens.title = `${fmtExact(totalTokens)} total tokens`;
  el.trKpiTotalSub.textContent = `In ${fmtNum(totalInput)} · Out ${fmtNum(totalOutput)}`;

  el.trKpiRate.textContent = fmtPct(windowRate);
  el.trKpiRate.className = `stat-tile-val rate-${winLvl}`;
  el.trKpiRange.textContent =
    slice.length > 0
      ? `${slice[0].date.slice(5)} ~ ${slice[slice.length - 1].date.slice(5)}`
      : '--';

  el.trKpiCache.textContent = fmtNum(totalCacheRead);
  el.trKpiUncached.textContent = `Uncached ${fmtNum(totalUncached)}`;

  if (peakDay !== null) {
    const pd = peakDay as DailyTrendPoint;
    el.trKpiPeak.textContent = fmtNum(pd.totalTokens);
    el.trKpiPeakDate.textContent = `${pd.date} (${pd.stepCount}步)`;
  } else {
    el.trKpiPeak.textContent = '--';
    el.trKpiPeakDate.textContent = '暂无数据';
  }

  el.trKpiDays.textContent = `${activeDays} / ${slice.length} 天`;
  el.trKpiSteps.textContent = `共 ${fmtExact(totalSteps)} 步`;

  if (bestDay !== null) {
    const bd = bestDay as DailyTrendPoint;
    el.trKpiBest.textContent = fmtPct(bd.hitRate);
    el.trKpiBestDate.textContent = `${bd.date} (${bd.stepCount}步)`;
  } else {
    el.trKpiBest.textContent = '--';
    el.trKpiBestDate.textContent = '暂无数据';
  }

  // Chart 1: Enlarged Daily Total Token Usage Chart
  renderTokenTrendChart(slice, windowModels);

  // Chart 2: Enlarged Composite Cache Hit Rate SVG Chart
  const width = 960;
  const height = 250;
  const padL = 44;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = slice.length;
  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(4, Math.min(26, slotW * 0.66));

  const gridPcts = [0, 0.25, 0.5, 0.75, 1];
  const gridSvg = gridPcts
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="${cls}" />
        <text x="${padL - 7}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${Math.round(p * 100)}%</text>`;
    })
    .join('');

  const avgRefSvg =
    windowRate !== null
      ? (() => {
          const refY = padT + plotH * (1 - Math.max(0, Math.min(1, windowRate)));
          const labelY = Math.max(padT + 11, refY - 5);
          const lblText = `均值 ${fmtPct(windowRate)}`;
          return `<line x1="${padL}" y1="${refY.toFixed(1)}" x2="${width - padR}" y2="${refY.toFixed(1)}" class="ref-line" />
            <rect x="${(width - padR - 72).toFixed(1)}" y="${(labelY - 10).toFixed(1)}" width="68" height="13" rx="3" fill="var(--bg-secondary)" opacity="0.9" />
            <text x="${width - padR - 6}" y="${labelY.toFixed(1)}" text-anchor="end" class="ref-label">${lblText}</text>`;
        })()
      : '';

  const lineCoords: Array<{ x: number; y: number }> = [];
  const tickStep = n <= 7 ? 1 : n <= 30 ? 4 : 10;

  const slotsSvg = slice
    .map((d, i) => {
      const slotX = padL + i * slotW;
      const barX = slotX + (slotW - barW) / 2;
      const cx = slotX + slotW / 2;
      const hasData = d.stepCount > 0 && d.hitRate !== null;
      const lvl = hasData ? rateLevel(d.hitRate) : 'empty';
      const barH = hasData ? Math.max(3, d.hitRate! * plotH) : 3;
      const barY = padT + (plotH - barH);

      if (hasData) {
        lineCoords.push({ x: cx, y: barY });
      }

      const showTick =
        i === 0 || i === n - 1 || (i % tickStep === 0 && n - 1 - i >= 2);
      const xLabel = showTick
        ? `<text x="${cx.toFixed(1)}" y="${height - 7}" text-anchor="middle" class="axis-text">${d.date.slice(5)}</text>`
        : '';

      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
        <rect x="${barX.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" class="bar-${lvl}" />
        ${xLabel}
      </g>`;
    })
    .join('');

  const polylineSvg =
    lineCoords.length >= 2
      ? `<polyline class="trend-line" points="${lineCoords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" />`
      : '';
  const dotsSvg = lineCoords
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.2" class="trend-dot" />`,
    )
    .join('');

  el.trChartContainer.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="svg-chart" style="height: 250px" role="img" aria-label="每日缓存命中率复合趋势图">
    ${gridSvg}
    ${slotsSvg}
    ${avgRefSvg}
    ${polylineSvg}
    ${dotsSvg}
  </svg>`;

  const defaultIdx =
    activeTrendIdx >= 0 && activeTrendIdx < slice.length
      ? activeTrendIdx
      : lastActiveIdx >= 0
        ? lastActiveIdx
        : slice.length - 1;
  updateTrendInspector(defaultIdx);

  // Per-model breakdown section
  const activeModels =
    modelScope === 'window' ? windowModels : stats.modelUsage;
  el.trModelBars.innerHTML = renderModelBarsHtml(activeModels);
  el.trModelTableBody.innerHTML = activeModels.length
    ? activeModels
        .map((m) => {
          const lvl = rateLevel(m.hitRate);
          const color = getModelColor(m.model);
          return `<tr>
            <td>
              <span class="model-name-wrap">
                <span class="model-dot" style="background: ${color}"></span>
                <span class="mono-num"><strong>${escapeHtml(m.model)}</strong></span>
              </span>
            </td>
            <td class="mono-num">${(m.shareOfTotalTokens * 100).toFixed(1)}%</td>
            <td class="mono-num"><strong>${fmtNum(m.totalTokens)}</strong></td>
            <td class="mono-num rate-${lvl}"><strong>${fmtPct(m.hitRate)}</strong></td>
            <td class="mono-num">${fmtNum(m.totalCacheRead)}</td>
            <td class="mono-num">${fmtNum(m.totalUncachedInput)}</td>
            <td class="mono-num" style="color: var(--c-output)">${fmtNum(m.totalOutput)}</td>
            <td class="mono-num">${fmtExact(m.stepCount)} <span style="color: var(--text-tertiary)">(冷 ${m.coldCacheCount})</span></td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="8" class="empty-box">该范围内暂无模型使用记录</td></tr>';

  // Active days table (reverse chronological)
  const activeRows = [...slice]
    .filter((d) => d.stepCount > 0)
    .reverse()
    .map((d) => {
      const lvl = rateLevel(d.hitRate);
      const pctW =
        d.hitRate !== null
          ? Math.max(2, Math.min(100, d.hitRate * 100)).toFixed(1)
          : '0';
      const topModelEntry = Object.entries(d.models || {}).sort(
        (a, b) => b[1].totalTokens - a[1].totalTokens,
      )[0];
      const topModelHtml = topModelEntry
        ? `<span class="chip mono-num">${escapeHtml(topModelEntry[0])}</span>`
        : '<span style="color: var(--text-tertiary)">--</span>';
      return `<tr>
        <td class="mono-num"><strong>${escapeHtml(d.date)}</strong></td>
        <td class="mono-num"><strong>${fmtNum(d.totalTokens)}</strong></td>
        <td>
          <div class="inline-rate">
            <span class="mono-num rate-${lvl}" style="min-width: 44px"><strong>${fmtPct(d.hitRate)}</strong></span>
            <div class="tiny-track"><div class="tiny-fill fill-${lvl}" style="width: ${pctW}%"></div></div>
          </div>
        </td>
        <td class="mono-num">${fmtNum(d.totalCacheRead)}</td>
        <td class="mono-num">${fmtNum(d.totalUncachedInput)}</td>
        <td class="mono-num" style="color: var(--c-output)">${fmtNum(d.totalOutput)}</td>
        <td class="mono-num">${d.stepCount} <span style="color: var(--text-tertiary)">(冷 ${d.coldCacheCount})</span></td>
        <td>${topModelHtml}</td>
      </tr>`;
    })
    .join('');

  el.trTableBody.innerHTML =
    activeRows ||
    '<tr><td colspan="8" class="empty-box">该时间窗口内暂无活跃记录</td></tr>';
}

function renderConversations(stats: CacheStatsResult): void {
  const q = searchQuery.trim().toLowerCase();
  let filtered = stats.conversations.filter((conv) => {
    if (statusFilter === 'active' && conv.deleted) return false;
    if (statusFilter === 'deleted' && !conv.deleted) return false;
    if (!q) return true;
    return (
      conv.title.toLowerCase().includes(q) ||
      conv.model.toLowerCase().includes(q) ||
      conv.id.toLowerCase().includes(q)
    );
  });

  filtered = [...filtered].sort((a, b) => {
    switch (sortKey) {
      case 'rate_desc':
        return b.overallHitRate - a.overallHitRate || b.mtimeMs - a.mtimeMs;
      case 'rate_asc': {
        const aVal = a.stepCount > 0 ? a.overallHitRate : 999;
        const bVal = b.stepCount > 0 ? b.overallHitRate : 999;
        return aVal - bVal || b.mtimeMs - a.mtimeMs;
      }
      case 'tokens_desc':
        return b.totalInput - a.totalInput || b.mtimeMs - a.mtimeMs;
      case 'recent':
      default:
        return b.mtimeMs - a.mtimeMs;
    }
  });

  el.convCount.textContent = `${filtered.length} / ${stats.conversations.length} 个对话`;
  el.convAllList.innerHTML = renderConvRowsHtml(filtered);
}

function updateDetailStepInspector(steps: StepMetric[], idx: number): void {
  const step = steps[idx];
  if (!step) {
    el.dtInspector.textContent = '暂无步骤数据';
    return;
  }
  activeStepIdx = idx;
  const slots = el.dtChartContainer.querySelectorAll('.chart-slot');
  slots.forEach((node) => {
    const slotIdx = Number((node as HTMLElement).dataset.idx);
    node.classList.toggle('is-active', slotIdx === idx);
  });

  const lvl = rateLevel(step.hitRate);
  el.dtInspector.innerHTML = `
    <span><strong class="mono-num">#${step.stepIndex}</strong> (${escapeHtml(step.type)}) · 命中率 <strong class="mono-num rate-${lvl}">${fmtPct(step.hitRate)}</strong></span>
    <span class="mono-num">${fmtTime(step.createdAt)} · Cache ${fmtExact(step.cacheRead)} / Input ${fmtExact(step.totalInput)} · Out ${fmtExact(step.outputTokens)}</span>
  `;
}

function syncDetailSelectOptions(stats: CacheStatsResult): void {
  const autoLabel =
    stats.autoFollow && stats.selectedId
      ? `⚡ 自动跟随最新 (${stats.selectedTitle})`
      : '⚡ 自动跟随最新对话';
  const sig = `${autoLabel}|${stats.conversations
    .map((c) => `${c.id}:${c.deleted ? 1 : 0}:${c.stepCount}:${c.overallHitRate.toFixed(3)}`)
    .join(',')}`;

  if (sig !== lastConvOptionsSig) {
    lastConvOptionsSig = sig;
    const options: string[] = [
      `<option value="">${escapeHtml(autoLabel)}</option>`,
    ];
    for (const conv of stats.conversations) {
      const prefix = conv.deleted ? '[已删] ' : '';
      const label = `${prefix}${conv.title} · ${conv.stepCount > 0 ? fmtPct(conv.overallHitRate) : '--'} (${conv.stepCount}步)`;
      options.push(
        `<option value="${escapeHtml(conv.id)}">${escapeHtml(label)}</option>`,
      );
    }
    el.detailConvSelect.innerHTML = options.join('');
  }
  if (el.detailConvSelect.value !== selectedConversationId) {
    el.detailConvSelect.value = selectedConversationId;
  }
  el.btnAutoFollow.hidden = selectedConversationId.length === 0;
}

function renderDetail(stats: CacheStatsResult): void {
  syncDetailSelectOptions(stats);

  const { summary, latestStep, recentSteps } = stats;
  el.dtDeletedBadge.hidden = !summary.deleted;
  const hasData = Boolean(stats.selectedId && summary.stepCount > 0);
  const overallLvl = hasData ? rateLevel(summary.overallHitRate) : 'none';

  el.dtOverallRate.textContent = hasData ? fmtPct(summary.overallHitRate) : '--';
  el.dtOverallRate.className = `kpi-big rate-${overallLvl}`;
  const cacheShare =
    summary.totalInput > 0
      ? (summary.totalCacheRead / summary.totalInput) * 100
      : 0;
  const uncachedShare =
    summary.totalInput > 0 ? Math.max(0, 100 - cacheShare) : 0;
  el.dtCacheBar.style.width = `${cacheShare.toFixed(1)}%`;
  el.dtUncachedBar.style.width = `${uncachedShare.toFixed(1)}%`;
  el.dtOverallSub.textContent = `${fmtNum(summary.totalCacheRead)} / ${fmtNum(summary.totalInput)} 输入 Token`;

  const badge = stepBadgeInfo(latestStep);
  el.dtLatestBadge.textContent = badge.text;
  el.dtLatestBadge.className = badge.cls;
  if (latestStep) {
    const latestLvl = rateLevel(latestStep.hitRate);
    el.dtLatestRate.textContent = fmtPct(latestStep.hitRate);
    el.dtLatestRate.className = `kpi-big rate-${latestLvl}`;
    el.dtLatestSub.textContent = `#${latestStep.stepIndex} · ${latestStep.model}`;
  } else {
    el.dtLatestRate.textContent = '--';
    el.dtLatestRate.className = 'kpi-big rate-none';
    el.dtLatestSub.textContent = summary.model || 'unknown';
  }

  el.dtTokCache.textContent = fmtNum(summary.totalCacheRead);
  el.dtTokCache.title = `${fmtExact(summary.totalCacheRead)} tokens`;
  el.dtTokUncached.textContent = fmtNum(summary.totalUncachedInput);
  el.dtTokUncached.title = `${fmtExact(summary.totalUncachedInput)} tokens`;
  el.dtTokOutput.textContent = fmtNum(summary.totalOutput);
  el.dtTokOutput.title = `${fmtExact(summary.totalOutput)} tokens`;
  el.dtTokSteps.textContent = `${summary.stepCount} (冷 ${summary.coldCacheCount})`;

  el.dtChartCaption.textContent = `最近 ${recentSteps.length} 步（蓝色边框/圆点为 Checkpoint）`;

  if (!recentSteps.length) {
    el.dtChartContainer.innerHTML = '<div class="empty-box">暂无模型步骤数据</div>';
    el.dtInspector.textContent = '暂无步骤数据';
    el.dtStepsBody.innerHTML =
      '<tr><td colspan="7" class="empty-box">暂无步骤记录</td></tr>';
    return;
  }

  const width = 960;
  const height = 230;
  const padL = 40;
  const padR = 12;
  const padT = 14;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = recentSteps.length;
  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(5, Math.min(26, slotW * 0.7));

  const gridSvg = [0, 0.5, 1]
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="${cls}" />
      <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${Math.round(p * 100)}%</text>`;
    })
    .join('');

  const barsSvg = recentSteps
    .map((step, i) => {
      const slotX = padL + i * slotW;
      const barX = slotX + (slotW - barW) / 2;
      const pct = Math.max(0, Math.min(1, step.hitRate));
      const barH = Math.max(3, pct * plotH);
      const barY = padT + (plotH - barH);
      const lvl = rateLevel(step.hitRate);
      const cls =
        step.type === 'CHECKPOINT' ? `bar-${lvl} bar-checkpoint` : `bar-${lvl}`;
      const cpDot =
        step.type === 'CHECKPOINT'
          ? `<circle cx="${(barX + barW / 2).toFixed(1)}" cy="${(height - 7).toFixed(1)}" r="2.8" class="dot-checkpoint" />`
          : '';
      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
        <rect x="${barX.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" class="${cls}" />
        ${cpDot}
      </g>`;
    })
    .join('');

  el.dtChartContainer.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="svg-chart" style="height: 230px" role="img" aria-label="逐轮缓存命中率柱状图">
    ${gridSvg}
    ${barsSvg}
  </svg>`;

  const defaultStepIdx =
    activeStepIdx >= 0 && activeStepIdx < recentSteps.length
      ? activeStepIdx
      : recentSteps.length - 1;
  updateDetailStepInspector(recentSteps, defaultStepIdx);

  const rowsHtml = [...recentSteps]
    .reverse()
    .map((step) => {
      const lvl = rateLevel(step.hitRate);
      const pctW = Math.max(2, Math.min(100, step.hitRate * 100)).toFixed(1);
      const tag =
        step.type === 'CHECKPOINT'
          ? '<span class="tag tag-cp">CP</span>'
          : step.isColdStart
            ? '<span class="tag tag-cold">COLD</span>'
            : '<span class="tag tag-step">STEP</span>';
      return `<tr>
        <td class="mono-num">#${step.stepIndex}</td>
        <td class="mono-num" style="color: var(--text-secondary)">${escapeHtml(fmtTime(step.createdAt))}</td>
        <td>${tag}</td>
        <td>
          <div class="inline-rate">
            <span class="mono-num rate-${lvl}" style="min-width: 44px"><strong>${fmtPct(step.hitRate)}</strong></span>
            <div class="tiny-track"><div class="tiny-fill fill-${lvl}" style="width: ${pctW}%"></div></div>
          </div>
        </td>
        <td class="mono-num">${fmtNum(step.cacheRead)}</td>
        <td class="mono-num">${fmtNum(step.uncachedInput)}</td>
        <td class="mono-num" style="color: var(--text-secondary)">${fmtNum(step.outputTokens)}</td>
      </tr>`;
    })
    .join('');

  el.dtStepsBody.innerHTML = rowsHtml;
}

function renderAll(stats: CacheStatsResult): void {
  lastStats = stats;
  showError(null);
  el.statusText.textContent = fmtTime(stats.generatedAt);

  renderOverview(stats);
  renderTrends(stats);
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
  });
  (Object.keys(el.panes) as TabId[]).forEach((key) => {
    el.panes[key].hidden = key !== tab;
  });
}

function drillDownToConversation(convId: string): void {
  selectedConversationId = convId;
  activeStepIdx = -1;
  switchTab('detail');
  if (lastStats) {
    syncDetailSelectOptions(lastStats);
  }
  void refresh();
}

const app = new App({ name: 'Cache Hit Monitor', version: '1.0.0' }, {});

async function refresh(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  el.refreshBtn.disabled = true;
  el.refreshBtn.classList.add('is-spinning');
  try {
    const args: Record<string, unknown> = { max_steps: 40 };
    if (selectedConversationId) {
      args.conversation_id = selectedConversationId;
    }
    const result = await app.callServerTool({
      name: 'get_cache_stats',
      arguments: args,
    });
    if (result.isError) {
      const errText =
        result.content
          ?.map((c) => ('text' in c ? c.text : ''))
          .filter(Boolean)
          .join(' ') || '调用 get_cache_stats 失败';
      showError(errText);
      return;
    }
    if (result.structuredContent) {
      renderAll(result.structuredContent as unknown as CacheStatsResult);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showError(`刷新失败: ${msg}`);
  } finally {
    inFlight = false;
    el.refreshBtn.disabled = false;
    el.refreshBtn.classList.remove('is-spinning');
  }
}

function startSilentPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
  }
  pollTimer = window.setInterval(() => {
    if (document.hidden) return;
    void refresh();
  }, POLL_INTERVAL_MS);
}

// Event wiring
el.navTabs.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as TabId | undefined;
    if (tab) switchTab(tab);
  });
});

el.ovGotoDetail.addEventListener('click', () => {
  switchTab('detail');
});

el.ovGotoTrends.addEventListener('click', () => {
  switchTab('trends');
});

el.ovGotoModels.addEventListener('click', () => {
  switchTab('trends');
});

el.ovGotoConvs.addEventListener('click', () => {
  switchTab('conversations');
});

el.dayButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const raw = Number(btn.dataset.days);
    const days: 7 | 30 | 90 = raw === 7 ? 7 : raw === 90 ? 90 : 30;
    if (days === trendDays) return;
    trendDays = days;
    activeTrendIdx = -1;
    el.dayButtons.forEach((b) =>
      b.classList.toggle('is-active', Number(b.dataset.days) === trendDays),
    );
    if (lastStats) renderTrends(lastStats);
  });
});

el.tokenModeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: TokenChartMode =
      btn.dataset.tokenMode === 'model' ? 'model' : 'composition';
    if (mode === tokenChartMode) return;
    tokenChartMode = mode;
    el.tokenModeButtons.forEach((b) =>
      b.classList.toggle('is-active', b.dataset.tokenMode === tokenChartMode),
    );
    if (lastStats) renderTrends(lastStats);
  });
});

el.modelScopeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const scope: ModelScope =
      btn.dataset.modelScope === 'all' ? 'all' : 'window';
    if (scope === modelScope) return;
    modelScope = scope;
    el.modelScopeButtons.forEach((b) =>
      b.classList.toggle('is-active', b.dataset.modelScope === modelScope),
    );
    if (lastStats) renderTrends(lastStats);
  });
});

el.convSearch.addEventListener('input', () => {
  searchQuery = el.convSearch.value;
  if (lastStats) renderConversations(lastStats);
});

el.convStatusFilter.addEventListener('change', () => {
  statusFilter = el.convStatusFilter.value as StatusFilter;
  if (lastStats) renderConversations(lastStats);
});

el.convSort.addEventListener('change', () => {
  sortKey = el.convSort.value as SortKey;
  if (lastStats) renderConversations(lastStats);
});

function handleConvListClick(event: Event): void {
  const target = event.target as HTMLElement | null;
  const row = target?.closest<HTMLElement>('.conv-row[data-conv-id]');
  const convId = row?.dataset.convId;
  if (convId) {
    drillDownToConversation(convId);
  }
}

el.ovRecentConvs.addEventListener('click', handleConvListClick);
el.convAllList.addEventListener('click', handleConvListClick);

el.detailConvSelect.addEventListener('change', () => {
  selectedConversationId = el.detailConvSelect.value;
  activeStepIdx = -1;
  el.btnAutoFollow.hidden = selectedConversationId.length === 0;
  void refresh();
});

el.btnAutoFollow.addEventListener('click', () => {
  selectedConversationId = '';
  activeStepIdx = -1;
  el.detailConvSelect.value = '';
  el.btnAutoFollow.hidden = true;
  void refresh();
});

el.refreshBtn.addEventListener('click', () => {
  void refresh();
});

function handleOverviewMiniHover(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) {
    hideTooltip();
    return;
  }
  const idx = Number(slot.dataset.idx);
  const point = currentOverviewMiniDays[idx];
  if (point) {
    showTooltip(buildDayTooltipHtml(point), event.clientX, event.clientY);
  }
}

el.ovMiniChart.addEventListener('mousemove', handleOverviewMiniHover);
el.ovMiniChart.addEventListener('mouseleave', hideTooltip);

function handleTrendChartEvent(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) {
    hideTooltip();
    return;
  }
  const idx = Number(slot.dataset.idx);
  if (Number.isInteger(idx)) {
    updateTrendInspector(idx);
    const point = currentTrendWindow[idx];
    if (point) {
      showTooltip(buildDayTooltipHtml(point), event.clientX, event.clientY);
    }
  }
}

el.trTokenChartContainer.addEventListener('mousemove', handleTrendChartEvent);
el.trTokenChartContainer.addEventListener('click', handleTrendChartEvent);
el.trTokenChartContainer.addEventListener('mouseleave', hideTooltip);

el.trChartContainer.addEventListener('mousemove', handleTrendChartEvent);
el.trChartContainer.addEventListener('click', handleTrendChartEvent);
el.trChartContainer.addEventListener('mouseleave', hideTooltip);

function handleStepChartEvent(event: MouseEvent): void {
  if (!lastStats) return;
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) {
    hideTooltip();
    return;
  }
  const idx = Number(slot.dataset.idx);
  const step = lastStats.recentSteps[idx];
  if (Number.isInteger(idx) && step) {
    updateDetailStepInspector(lastStats.recentSteps, idx);
    showTooltip(buildStepTooltipHtml(step), event.clientX, event.clientY);
  }
}

el.dtChartContainer.addEventListener('mousemove', handleStepChartEvent);
el.dtChartContainer.addEventListener('click', handleStepChartEvent);
el.dtChartContainer.addEventListener('mouseleave', hideTooltip);
window.addEventListener('scroll', hideTooltip, { passive: true });

// MCP Apps SDK lifecycle (handlers registered before connect)
app.ontoolinput = (params) => {
  const args = params.arguments as Record<string, unknown> | undefined;
  if (args && typeof args.conversation_id === 'string') {
    selectedConversationId = args.conversation_id;
  }
  if (!lastStats) {
    el.statusText.textContent = '读取日志...';
  }
};

app.ontoolresult = (result) => {
  if (result.isError) {
    showError('工具返回错误');
    return;
  }
  if (result.structuredContent) {
    renderAll(result.structuredContent as unknown as CacheStatsResult);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function bootstrap(): Promise<void> {
  try {
    el.statusText.textContent = '连接宿主...';
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (!lastStats) {
      el.statusText.textContent = '加载数据...';
    }
    await refresh();
    startSilentPolling();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    el.statusText.textContent = '连接失败';
    showError(`连接宿主失败: ${msg}`);
  }
}

void bootstrap();
