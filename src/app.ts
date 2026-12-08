import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  CacheStatsResult,
  ConversationSummaryItem,
  DailyTrendPoint,
  StepMetric,
} from './transcript.js';

type TabId = 'overview' | 'trends' | 'conversations' | 'detail';
type SortKey = 'recent' | 'rate_desc' | 'rate_asc' | 'tokens_desc';
type StatusFilter = 'all' | 'active' | 'deleted';

const POLL_INTERVAL_MS = 10_000;
const GAUGE_CIRCUMFERENCE = 251.33; // 2 * pi * 40

let activeTab: TabId = 'overview';
let trendDays: 30 | 90 = 30;
let searchQuery = '';
let statusFilter: StatusFilter = 'all';
let sortKey: SortKey = 'recent';
let selectedConversationId = '';
let inFlight = false;
let lastStats: CacheStatsResult | null = null;
let pollTimer: number | null = null;
let lastConvOptionsSig = '';
let currentTrendWindow: DailyTrendPoint[] = [];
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
  ovGotoConvs: byId<HTMLButtonElement>('ov-goto-convs'),
  ovRecentConvs: byId<HTMLElement>('ov-recent-convs'),
  // Trends
  dayButtons: Array.from(
    document.querySelectorAll<HTMLButtonElement>('#view-trends .seg-btn'),
  ),
  trKpiRate: byId<HTMLElement>('tr-kpi-rate'),
  trKpiRange: byId<HTMLElement>('tr-kpi-range'),
  trKpiDays: byId<HTMLElement>('tr-kpi-days'),
  trKpiSteps: byId<HTMLElement>('tr-kpi-steps'),
  trKpiBest: byId<HTMLElement>('tr-kpi-best'),
  trKpiBestDate: byId<HTMLElement>('tr-kpi-best-date'),
  trKpiCache: byId<HTMLElement>('tr-kpi-cache'),
  trKpiUncached: byId<HTMLElement>('tr-kpi-uncached'),
  trInspector: byId<HTMLElement>('tr-inspector'),
  trChartContainer: byId<HTMLElement>('tr-chart-container'),
  trTableBody: byId<HTMLElement>('tr-table-body'),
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
  el.ovTodayCache.textContent = fmtNum(todaySummary.totalCacheRead);
  el.ovTodayUncached.textContent = fmtNum(todaySummary.totalUncachedInput);
  el.ovTodaySteps.textContent = `${todaySummary.stepCount} (冷 ${todaySummary.coldCacheCount})`;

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
  el.ovActiveMeta.textContent = `${summary.model} · ${summary.stepCount} 步 · ${fmtNum(summary.totalCacheRead)} / ${fmtNum(summary.totalInput)}`;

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
  el.ovGlobalTokens.textContent = `Cache ${fmtNum(globalSummary.totalCacheRead)} / Input ${fmtNum(globalSummary.totalInput)}`;
  el.ovPeriodSummary.textContent = `7日 ${fmtPct(periodSummary.last7dHitRate)} · 30日 ${fmtPct(periodSummary.last30dHitRate)}`;

  // 4. Mini 14-day bar chart
  const miniDays = stats.dailyTrends.slice(-14);
  const w = 640;
  const h = 84;
  const padX = 8;
  const padT = 8;
  const padB = 18;
  const plotW = w - padX * 2;
  const plotH = h - padT - padB;
  const slotW = plotW / Math.max(miniDays.length, 1);
  const barW = Math.max(10, Math.min(28, slotW * 0.65));

  const miniBars = miniDays
    .map((d, i) => {
      const x = padX + i * slotW + (slotW - barW) / 2;
      const hasData = d.stepCount > 0 && d.hitRate !== null;
      const lvl = hasData ? rateLevel(d.hitRate) : 'empty';
      const barH = hasData ? Math.max(4, d.hitRate! * plotH) : 3;
      const y = padT + (plotH - barH);
      const label = hasData
        ? `${d.date} · 命中率 ${fmtPct(d.hitRate)} · ${d.stepCount}步 · Cache ${fmtNum(d.totalCacheRead)}`
        : `${d.date} · 无调用`;
      const showDate = i === 0 || i === miniDays.length - 1 || i % 3 === 0;
      const dateLbl = showDate
        ? `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 4}" text-anchor="middle" class="axis-text">${d.date.slice(5)}</text>`
        : '';
      return `<g>
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" class="bar-${lvl}">
          <title>${escapeHtml(label)}</title>
        </rect>
        ${dateLbl}
      </g>`;
    })
    .join('');

  el.ovMiniChart.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="svg-chart" style="height: 84px" role="img" aria-label="近14天趋势">${miniBars}</svg>`;

  // 5. Recent active top 5 conversations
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

function renderTrends(stats: CacheStatsResult): void {
  const slice = stats.dailyTrends.slice(-trendDays);
  currentTrendWindow = slice;

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalUncached = 0;
  let totalSteps = 0;
  let activeDays = 0;
  let bestDay: DailyTrendPoint | null = null;
  let lastActiveIdx = -1;

  slice.forEach((d, idx) => {
    totalInput += d.totalInput;
    totalCacheRead += d.totalCacheRead;
    totalUncached += d.totalUncachedInput;
    totalSteps += d.stepCount;
    if (d.stepCount > 0 && d.hitRate !== null) {
      activeDays += 1;
      lastActiveIdx = idx;
      if (!bestDay || d.hitRate > (bestDay.hitRate ?? -1)) {
        bestDay = d;
      }
    }
  });

  const windowRate = totalInput > 0 ? totalCacheRead / totalInput : null;
  const winLvl = rateLevel(windowRate);

  el.trKpiRate.textContent = fmtPct(windowRate);
  el.trKpiRate.className = `stat-tile-val rate-${winLvl}`;
  el.trKpiRange.textContent =
    slice.length > 0
      ? `${slice[0].date.slice(5)} ~ ${slice[slice.length - 1].date.slice(5)}`
      : '--';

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

  el.trKpiCache.textContent = fmtNum(totalCacheRead);
  el.trKpiUncached.textContent = `Uncached ${fmtNum(totalUncached)}`;

  // Composite SVG chart
  const width = 720;
  const height = 186;
  const padL = 34;
  const padR = 10;
  const padT = 12;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = slice.length;
  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(2.5, Math.min(18, slotW * 0.66));

  const gridPcts = [0, 0.25, 0.5, 0.75, 1];
  const gridSvg = gridPcts
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      const label =
        p === 0 || p === 0.5 || p === 1
          ? `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${Math.round(p * 100)}%</text>`
          : '';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="${cls}" />${label}`;
    })
    .join('');

  const lineCoords: Array<{ x: number; y: number }> = [];
  const tickStep = n <= 30 ? 5 : 15;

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

      const showTick = i === 0 || i === n - 1 || i % tickStep === 0;
      const xLabel = showTick
        ? `<text x="${cx.toFixed(1)}" y="${height - 6}" text-anchor="middle" class="axis-text">${d.date.slice(5)}</text>`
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
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.8" class="trend-dot" />`,
    )
    .join('');

  el.trChartContainer.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="svg-chart" style="height: 186px" role="img" aria-label="每日缓存命中率复合趋势图">
    ${gridSvg}
    ${slotsSvg}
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
      return `<tr>
        <td class="mono-num"><strong>${escapeHtml(d.date)}</strong></td>
        <td class="mono-num">${d.conversationCount}</td>
        <td class="mono-num">${d.stepCount} <span style="color: var(--text-tertiary)">(冷 ${d.coldCacheCount})</span></td>
        <td>
          <div class="inline-rate">
            <span class="mono-num rate-${lvl}" style="min-width: 44px"><strong>${fmtPct(d.hitRate)}</strong></span>
            <div class="tiny-track"><div class="tiny-fill fill-${lvl}" style="width: ${pctW}%"></div></div>
          </div>
        </td>
        <td class="mono-num">${fmtNum(d.totalCacheRead)}</td>
        <td class="mono-num">${fmtNum(d.totalUncachedInput)}</td>
        <td class="mono-num" style="color: var(--text-secondary)">${fmtNum(d.totalOutput)}</td>
      </tr>`;
    })
    .join('');

  el.trTableBody.innerHTML =
    activeRows ||
    '<tr><td colspan="7" class="empty-box">该时间窗口内暂无活跃记录</td></tr>';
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

  const width = 680;
  const height = 144;
  const padL = 32;
  const padR = 8;
  const padT = 10;
  const padB = 18;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = recentSteps.length;
  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(4, Math.min(22, slotW * 0.7));

  const gridSvg = [0, 0.5, 1]
    .map((p) => {
      const y = padT + plotH * (1 - p);
      const cls = p === 0 ? 'axis-line' : 'grid-line';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="${cls}" />
      <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis-text">${Math.round(p * 100)}%</text>`;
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
          ? `<circle cx="${(barX + barW / 2).toFixed(1)}" cy="${(height - 7).toFixed(1)}" r="2.5" class="dot-checkpoint" />`
          : '';
      return `<g class="chart-slot" data-idx="${i}">
        <rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="chart-hit-bg" />
        <rect x="${barX.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" class="${cls}" />
        ${cpDot}
      </g>`;
    })
    .join('');

  el.dtChartContainer.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="svg-chart" style="height: 144px" role="img" aria-label="逐轮缓存命中率柱状图">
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

el.ovGotoConvs.addEventListener('click', () => {
  switchTab('conversations');
});

el.dayButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const days = Number(btn.dataset.days) === 90 ? 90 : 30;
    if (days === trendDays) return;
    trendDays = days;
    activeTrendIdx = -1;
    el.dayButtons.forEach((b) =>
      b.classList.toggle('is-active', Number(b.dataset.days) === trendDays),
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

function handleTrendChartEvent(event: Event): void {
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) return;
  const idx = Number(slot.dataset.idx);
  if (Number.isInteger(idx)) {
    updateTrendInspector(idx);
  }
}

el.trChartContainer.addEventListener('mouseover', handleTrendChartEvent);
el.trChartContainer.addEventListener('click', handleTrendChartEvent);

function handleStepChartEvent(event: Event): void {
  if (!lastStats) return;
  const target = event.target as HTMLElement | null;
  const slot = target?.closest<HTMLElement>('.chart-slot[data-idx]');
  if (!slot) return;
  const idx = Number(slot.dataset.idx);
  if (Number.isInteger(idx)) {
    updateDetailStepInspector(lastStats.recentSteps, idx);
  }
}

el.dtChartContainer.addEventListener('mouseover', handleStepChartEvent);
el.dtChartContainer.addEventListener('click', handleStepChartEvent);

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
