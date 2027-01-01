<script lang="ts">
  import { onMount } from 'svelte';
  import MentionIcon from '../icons/MentionIcon.svelte';
  import ChartLineIcon from 'phosphor-svelte/lib/ChartLine';
  import CommentIcon from '../icons/CommentIcon.svelte';
  import HeartIcon from '../icons/HeartIcon.svelte';
  import ZapIcon from '../icons/ZapIcon.svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import type { Notification } from '$lib/notificationStore';
  import {
    FETCH_SERIES_OF,
    VIEW_H,
    VIEW_W,
    buildChartSeries,
    buildSmoothSplinePaths,
    chartLayout,
    chartSeriesKeys,
    chartTitle,
    computeYTicks,
    countLabel,
    firstFullBucket,
    formatCompactSats,
    isAtLeast,
    nearestBucketIndex,
    plotPoints,
    xTickIndices,
    type ActivityChartMode,
    type ActivityPeriod,
    type ActivitySeries,
    type ActivitySeriesKey,
    type ChartLayout,
    type ChartPoint
  } from '$lib/notificationActivityChart';
  import { ensureActivityHistory7d, type ActivityHorizon } from '$lib/notificationActivityHistory';
  import { activityChartPrefs } from '$lib/notificationActivityPrefs';

  // One color and glyph per line: the icon and color each kind of row below already uses.
  const COLORS: Record<ActivitySeriesKey, string> = {
    zaps: '#f59e0b',
    replies: '#3b82f6',
    mentions: 'var(--color-primary)',
    reactions: '#ef4444'
  };
  const GLYPHS = {
    zaps: ZapIcon,
    replies: CommentIcon,
    mentions: MentionIcon,
    reactions: HeartIcon
  } as const;
  // The count's noun on each tab. The Mentions tab lists replies too, so it counts notes.
  const NOUNS: Record<ActivityChartMode, Record<string, string>> = {
    all: { zaps: 'zap', replies: 'reply', mentions: 'mention', reactions: 'reaction' },
    zaps: { zaps: 'zap' },
    replies: { replies: 'reply' },
    mentions: { mentions: 'note' },
    reactions: { reactions: 'reaction' }
  };
  // The usual busiest first, so the scarcest (zaps) stays visible on top.
  const DRAW_ORDER: readonly ActivitySeriesKey[] = ['reactions', 'replies', 'mentions', 'zaps'];

  /** Everything the charts may count: the notifications their lists show, none muted or spam. */
  export let notifications: Notification[];
  /** The tab the chart is drawn for. */
  export let mode: ActivityChartMode;
  /** Where each series' week stops being complete; a count before it is "at least". */
  export let horizon: ActivityHorizon = {};

  interface SeriesModel {
    series: ActivitySeries;
    points: ChartPoint[];
    /** The first bucket counted in full; earlier ones would read as quiet. */
    firstFull: number;
    /** The stretch the week covers in full. */
    drawn: ChartPoint[];
    linePath: string;
    areaPath: string;
  }

  interface ChartModel {
    keys: ActivitySeriesKey[];
    byKey: Partial<Record<ActivitySeriesKey, SeriesModel>>;
    layout: ChartLayout;
    yTicks: number[];
    yMax: number;
    empty: boolean;
  }

  interface SeriesCount {
    /** What the summary shows: a bare number in the legend, a counted noun on a single chart. */
    text: string;
    /** The count read aloud: "30 notes", "500+ reactions". */
    spoken: string;
  }

  interface ChartView {
    title: string;
    counts: Partial<Record<ActivitySeriesKey, SeriesCount>>;
    sats: string;
    range: string;
    label: string;
  }

  const gradId = 'activity-grad-' + Math.random().toString(36).slice(2);
  let nowSec = Math.floor(Date.now() / 1000);
  let svgEl: SVGSVGElement;
  let slotEl: HTMLElement;
  let mounted = false;
  let hoverIdx: number | null = null;

  function buildModel(
    items: Notification[],
    tab: ActivityChartMode,
    marks: ActivityHorizon,
    at: number,
    period: ActivityPeriod,
    width: number
  ): ChartModel {
    const series = buildChartSeries(items, tab, period, at);
    const keys = chartSeriesKeys(tab);
    let maxCount = 0;
    for (const key of keys) maxCount = Math.max(maxCount, series[key]!.maxCount);
    const { yMax, ticks } = computeYTicks(maxCount);
    const layout = chartLayout(yMax, width);
    const byKey: ChartModel['byKey'] = {};
    let empty = true;
    for (const key of keys) {
      const s = series[key]!;
      if (s.totalCount > 0) empty = false;
      const points = plotPoints(s, layout, yMax);
      const firstFull = firstFullBucket(s, marks[FETCH_SERIES_OF[key]] ?? 0);
      const drawn = points.slice(firstFull);
      byKey[key] = {
        series: s,
        points,
        firstFull,
        drawn,
        ...buildSmoothSplinePaths(drawn, layout.baselineY)
      };
    }
    return { keys, byKey, layout, yTicks: ticks, yMax, empty };
  }

  // "30 replies", or "500+ reactions" when the week stops being complete before the count reaches.
  function spokenCount(key: ActivitySeriesKey, n: number, plus: boolean): string {
    return countLabel(NOUNS[mode][key], n, plus);
  }

  function summarize(m: ChartModel, tab: ActivityChartMode, period: ActivityPeriod): ChartView {
    const active = hoverIdx != null ? m.byKey[m.keys[0]]!.series.buckets[hoverIdx] : null;
    const counts: ChartView['counts'] = {};
    for (const key of m.keys) {
      const s = m.byKey[key]!.series;
      // Each series reads its own bucket: in All, the lead (notes) bucket says nothing of zaps.
      const bucket = hoverIdx != null ? s.buckets[hoverIdx] : null;
      const fromSec = bucket ? bucket.startSec : s.buckets[0].startSec;
      const n = bucket ? bucket.count : s.totalCount;
      const plus = isAtLeast(horizon[FETCH_SERIES_OF[key]], fromSec);
      const spoken = spokenCount(key, n, plus);
      // In the legend the glyphs are the labels, so the count stands alone.
      counts[key] = { text: tab === 'all' ? (plus ? `${n}+` : `${n}`) : spoken, spoken };
    }
    const range = active ? active.fullLabel : period === '7d' ? 'Last 7 days' : 'Last 24h';
    const sats = formatCompactSats(
      hoverIdx != null
        ? (m.byKey.zaps?.series.buckets[hoverIdx].sats ?? 0)
        : (m.byKey.zaps?.series.totalSats ?? 0),
      (n) => n.toLocaleString()
    );
    const summary = m.keys.map((key) => counts[key]!.spoken).join(', ');
    const title = chartTitle(tab);
    return {
      title,
      counts,
      sats: `${sats} sats`,
      range,
      label:
        tab === 'zaps'
          ? `${title}: ${summary}, ${sats} sats, ${range}`
          : `${title}: ${summary}, ${range}`
    };
  }

  $: period = $activityChartPrefs.period;
  $: open = $activityChartPrefs.open;
  // Drawn one unit to a pixel, so the axis text and lines keep their size on a wide card.
  let svgWidth = VIEW_W;
  $: model = buildModel(notifications, mode, horizon, nowSec, period, svgWidth);
  $: lead = model.byKey[model.keys[0]]!;
  $: view = summarize(model, mode, period);
  // The week's history feeds every tab's chart; one fetch, gated by its own TTL.
  $: if (mounted && open) ensureActivityHistory7d($ndk, $userPublickey).catch(() => {});
  // Closed, the card takes no space and is out of the tab order and the accessibility tree.
  $: if (slotEl) slotEl.inert = !open;

  onMount(() => {
    mounted = true;
    const timer = setInterval(() => (nowSec = Math.floor(Date.now() / 1000)), 60_000);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(([entry]) => {
        const w = Math.round(entry.contentRect.width);
        // Closed, the card has no width worth laying out for.
        if (w > 0 && w !== svgWidth) svgWidth = w;
      });
      ro.observe(svgEl);
    }
    return () => {
      clearInterval(timer);
      ro?.disconnect();
    };
  });

  function svgX(e: PointerEvent): number {
    const rect = svgEl.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return ((e.clientX - rect.left) / rect.width) * model.layout.viewW;
  }

  function scrubAt(e: PointerEvent) {
    const lead = model.byKey[model.keys[0]]!;
    hoverIdx = nearestBucketIndex(svgX(e), lead.series.buckets.length, model.layout);
  }

  function clearScrub() {
    if (hoverIdx == null) return;
    hoverIdx = null;
  }

  $: toggleLabel = open ? 'Hide activity chart' : 'Show activity chart';
</script>

<section class="activity-section">
  <div class="activity-bar">
    <span class="activity-title">{view.title}</span>
    <div class="activity-controls">
      <div class="activity-periods" role="group" aria-label="Activity time range">
        <button
          type="button"
          class="activity-period"
          class:active={open && period === '24h'}
          aria-pressed={open && period === '24h' ? 'true' : 'false'}
          on:click={() => activityChartPrefs.setPeriod('24h')}
        >
          24h
        </button>
        <button
          type="button"
          class="activity-period"
          class:active={open && period === '7d'}
          aria-pressed={open && period === '7d' ? 'true' : 'false'}
          on:click={() => activityChartPrefs.setPeriod('7d')}
        >
          7d
        </button>
      </div>
      <button
        type="button"
        class="activity-chart-toggle"
        class:active={open}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls="notifications-activity-chart"
        aria-label={toggleLabel}
        title={toggleLabel}
        on:click={() => activityChartPrefs.toggleOpen()}
      >
        <ChartLineIcon size={16} />
      </button>
    </div>
  </div>

  <div id="notifications-activity-chart" class="activity-chart-slot" class:open bind:this={slotEl}>
    <div class="activity-chart-clip">
      <div class="activity-chart">
        <div class="activity-chart-head">
          <div class="activity-chart-summary" class:activity-summary-all={mode === 'all'}>
            {#if mode === 'all'}
              {#each model.keys as key (key)}
                <span
                  class="activity-sum-item"
                  style="--series: {COLORS[key]}"
                  aria-label={view.counts[key]?.spoken ?? ''}
                  title={view.counts[key]?.spoken ?? ''}
                >
                  <span class="activity-sum-glyph" aria-hidden="true">
                    <svelte:component this={GLYPHS[key]} size={13} weight="fill" />
                  </span>
                  <span class="activity-sum-count">{view.counts[key]?.text ?? ''}</span>
                </span>
              {/each}
            {:else}
              <span
                class="activity-sum-glyph"
                style="--series: {COLORS[model.keys[0]]}"
                aria-hidden="true"
              >
                <svelte:component this={GLYPHS[model.keys[0]]} size={13} weight="fill" />
              </span>
              <span class="activity-count">{view.counts[model.keys[0]]?.text ?? ''}</span>
              {#if mode === 'zaps'}
                <span class="activity-sep" aria-hidden="true">·</span>
                <span class="activity-sats">{view.sats}</span>
              {/if}
            {/if}
          </div>
          <span class="activity-range">{view.range}</span>
        </div>

        <svg
          class="activity-chart-svg"
          viewBox="0 0 {model.layout.viewW} {VIEW_H}"
          role="img"
          aria-label={view.label}
          bind:this={svgEl}
          on:pointerdown={scrubAt}
          on:pointermove={scrubAt}
          on:pointerleave={clearScrub}
          on:pointercancel={clearScrub}
        >
          <defs>
            {#if mode !== 'all'}
              <linearGradient
                id={gradId}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
                style="--series: {COLORS[model.keys[0]]}"
              >
                <stop offset="0%" class="activity-grad-top" />
                <stop offset="70%" class="activity-grad-mid" />
                <stop offset="100%" class="activity-grad-end" />
              </linearGradient>
            {/if}
          </defs>

          {#each model.yTicks as tick (tick)}
            {@const y = model.layout.baselineY - (tick / model.yMax) * model.layout.plotH}
            <line
              class="activity-gridline"
              x1={model.layout.padLeft}
              x2={model.layout.viewW - model.layout.padRight}
              y1={y}
              y2={y}
            />
            <text
              class="activity-axis-label activity-y-label"
              x={model.layout.padLeft - 5}
              y={y + 3}
              text-anchor="end">{tick}</text
            >
          {/each}

          {#if model.empty}
            <line
              class="activity-empty-line"
              x1={model.layout.padLeft}
              x2={model.layout.viewW - model.layout.padRight}
              y1={model.layout.baselineY}
              y2={model.layout.baselineY}
            />
          {:else}
            {#each DRAW_ORDER as key (key)}
              {@const m = model.byKey[key]}
              {#if m && m.drawn.length && !(mode === 'all' && m.series.totalCount === 0)}
                <g class="activity-series" style="--series: {COLORS[key]}">
                  {#if mode !== 'all' && m.areaPath}
                    <path class="activity-area" d={m.areaPath} fill="url(#{gradId})" />
                  {/if}
                  {#if m.linePath}
                    <path class="activity-line" d={m.linePath} fill="none" />
                  {/if}
                  {#if period === '7d'}
                    {#each m.drawn as pt, i (i)}
                      {#if pt.count > 0}
                        <circle class="activity-dot" cx={pt.x} cy={pt.y} r="2.5" />
                      {/if}
                    {/each}
                  {/if}
                </g>
              {/if}
            {/each}
          {/if}

          {#each xTickIndices(period) as idx (idx)}
            {@const pt = lead.points[idx]}
            {@const last = lead.points.length - 1}
            <text
              class="activity-axis-label activity-x-label"
              x={pt.x}
              y={VIEW_H - 4}
              text-anchor={idx === 0 ? 'start' : idx === last ? 'end' : 'middle'}>{pt.label}</text
            >
          {/each}

          {#if hoverIdx != null}
            {@const x = lead.points[hoverIdx].x}
            <g class="activity-hover">
              <line
                class="activity-hover-guide"
                x1={x}
                x2={x}
                y1={model.layout.padTop}
                y2={model.layout.baselineY}
              />
              {#each model.keys as key (key)}
                {@const m = model.byKey[key]}
                {#if m && hoverIdx >= m.firstFull}
                  <g style="--series: {COLORS[key]}">
                    <circle class="activity-hover-halo" cx={x} cy={m.points[hoverIdx].y} r="6" />
                    <circle class="activity-hover-dot" cx={x} cy={m.points[hoverIdx].y} r="3" />
                  </g>
                {/if}
              {/each}
            </g>
          {/if}
        </svg>
      </div>
    </div>
  </div>
</section>

<style>
  .activity-section {
    margin-bottom: 1.5rem;
  }
  .activity-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .activity-title {
    font-size: 0.6875rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .activity-controls {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    flex-shrink: 0;
  }
  .activity-periods {
    display: inline-flex;
    padding: 2px;
    border-radius: 0.5rem;
    background: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
  }
  .activity-period {
    min-width: 2rem;
    height: 1.375rem;
    padding: 0 0.4375rem;
    border: none;
    border-radius: 0.375rem;
    background: transparent;
    color: var(--color-text-secondary);
    font-size: 0.6875rem;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    transition:
      color 0.14s,
      background 0.14s;
  }
  .activity-period.active {
    background: var(--color-action);
    color: var(--color-on-action);
  }
  .activity-chart-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.75rem;
    height: 1.75rem;
    padding: 0;
    border-radius: 0.5rem;
    background: transparent;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-secondary);
    cursor: pointer;
    transition:
      color 0.14s,
      border-color 0.14s;
  }
  .activity-chart-toggle.active {
    color: var(--color-primary);
    border-color: var(--color-primary);
  }
  /* The card opens and closes in a slot: rows from 0fr to 1fr, so it grows to its own height
     whatever the theme makes it, and the inner wrapper is what clips. */
  .activity-chart-slot {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transition:
      grid-template-rows 0.24s ease,
      opacity 0.18s ease;
  }
  .activity-chart-slot.open {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-top: 0.5rem;
  }
  .activity-chart-clip {
    min-height: 0;
    overflow: hidden;
  }
  @media (prefers-reduced-motion: reduce) {
    .activity-chart-slot {
      transition: none;
    }
  }
  .activity-chart {
    padding: 0.625rem 0.625rem 0.375rem;
    border-radius: 0.75rem;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
  }
  .activity-chart-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.125rem 0.5rem;
    margin-bottom: 0.25rem;
    font-variant-numeric: tabular-nums;
  }
  .activity-chart-summary {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    min-width: 0;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  /* All: a glyph and a count per series, which doubles as the legend. */
  .activity-summary-all {
    gap: 0.625rem;
  }
  .activity-sum-item {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-weight: 700;
    white-space: nowrap;
  }
  .activity-sum-glyph {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    color: var(--series);
  }
  .activity-count {
    font-weight: 700;
    white-space: nowrap;
  }
  .activity-sep {
    color: var(--color-text-secondary);
    flex-shrink: 0;
  }
  .activity-sats {
    color: var(--series);
    font-weight: 700;
    white-space: nowrap;
  }
  .activity-range {
    font-size: 0.6875rem;
    color: var(--color-text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .activity-chart-svg {
    display: block;
    width: 100%;
    height: auto;
    direction: ltr;
    touch-action: pan-y;
    user-select: none;
    -webkit-user-select: none;
    cursor: crosshair;
  }
  .activity-grad-top {
    stop-color: var(--series);
    stop-opacity: 0.34;
  }
  .activity-grad-mid {
    stop-color: var(--series);
    stop-opacity: 0.08;
  }
  .activity-grad-end {
    stop-color: var(--series);
    stop-opacity: 0;
  }
  .activity-gridline {
    stroke: var(--color-input-border);
    stroke-width: 1;
  }
  .activity-empty-line {
    stroke: var(--color-text-secondary);
    stroke-width: 1.5;
    stroke-dasharray: 4 4;
  }
  .activity-area {
    pointer-events: none;
  }
  .activity-line {
    stroke: var(--series);
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .activity-dot {
    fill: var(--series);
    stroke: var(--color-bg-secondary);
    stroke-width: 1.5;
  }
  .activity-axis-label {
    fill: var(--color-text-secondary);
    font-size: 9.5px;
    font-variant-numeric: tabular-nums;
  }
  .activity-y-label {
    font-size: 9px;
  }
  .activity-hover {
    pointer-events: none;
  }
  .activity-hover-guide {
    stroke: var(--color-text-secondary);
    stroke-width: 1;
    stroke-dasharray: 2 2;
  }
  .activity-hover-halo {
    fill: var(--series);
    fill-opacity: 0.24;
  }
  .activity-hover-dot {
    fill: var(--series);
    stroke: var(--color-bg-secondary);
    stroke-width: 1.75;
  }
</style>
