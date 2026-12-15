/**
 * The math behind the notifications tab's activity chart, ported from Sidecar's
 * zap-activity-chart.js (dmnyc/sidecar#796). One series per kind of notification,
 * bucketed by hour or by day and drawn as a monotone spline that never dips below
 * the baseline on a flat-zero run. Pure: no DOM, no stores, no clock of its own.
 */
import type { Notification } from './notificationStore';

export type ActivityPeriod = '24h' | '7d';

/** A chart line: one per tab after All. */
export type ActivitySeriesKey = 'zaps' | 'replies' | 'mentions' | 'reactions';

/** A chart's lines, in the order its legend lists them: the tabs' order. */
export const ACTIVITY_SERIES: readonly ActivitySeriesKey[] = [
  'zaps',
  'replies',
  'mentions',
  'reactions'
];

/**
 * What the week's history asks the relays for: one filter per fetch series. Replies and
 * mentions are both notes (kinds 1 and 1111), so they share one filter, and its relay cap.
 */
export type ActivityFetchSeries = 'zaps' | 'notes' | 'reactions';

/** The fetch series whose cap a chart line inherits. */
export const FETCH_SERIES_OF: Record<ActivitySeriesKey, ActivityFetchSeries> = {
  zaps: 'zaps',
  replies: 'notes',
  mentions: 'notes',
  reactions: 'reactions'
};

/** The tab the chart is drawn for: the tab's own notification types, nothing else. */
export type ActivityChartMode = 'all' | 'zaps' | 'replies' | 'mentions' | 'reactions';

const MODES: Record<
  ActivityChartMode,
  { title: string; series: [ActivitySeriesKey, Notification['type'][]][] }
> = {
  all: {
    title: 'Activity',
    series: [
      ['zaps', ['zap']],
      ['replies', ['comment']],
      ['mentions', ['mention']],
      ['reactions', ['reaction', 'repost']]
    ]
  },
  zaps: { title: 'Zap activity', series: [['zaps', ['zap']]] },
  replies: { title: 'Reply activity', series: [['replies', ['comment']]] },
  // The Mentions tab lists replies too, so its chart counts them; in All the @ line is
  // mentions alone, beside the replies line.
  mentions: { title: 'Note activity', series: [['mentions', ['mention', 'comment']]] },
  // A repost is filed with reactions, as Sidecar files it.
  reactions: { title: 'Reaction activity', series: [['reactions', ['reaction', 'repost']]] }
};

export function isActivityChartMode(mode: unknown): mode is ActivityChartMode {
  return typeof mode === 'string' && mode in MODES;
}

export function chartTitle(mode: ActivityChartMode): string {
  return MODES[mode].title;
}

export function chartSeriesKeys(mode: ActivityChartMode): ActivitySeriesKey[] {
  return MODES[mode].series.map(([key]) => key);
}

/** The line a notification is counted on for this tab, or null when the tab does not chart it. */
export function chartSeriesOf(
  mode: ActivityChartMode,
  type: Notification['type']
): ActivitySeriesKey | null {
  for (const [key, types] of MODES[mode].series) if (types.includes(type)) return key;
  return null;
}

export interface ActivityEvent {
  id: string;
  /** Unix seconds. */
  createdAt: number;
  sats: number;
}

export interface ActivityBucket {
  startSec: number;
  endSec: number;
  label: string;
  fullLabel: string;
  count: number;
  sats: number;
}

export interface ActivitySeries {
  period: ActivityPeriod;
  buckets: ActivityBucket[];
  totalCount: number;
  totalSats: number;
  maxCount: number;
  maxSats: number;
}

export interface ChartLayout {
  viewW: number;
  viewH: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  plotW: number;
  plotH: number;
  baselineY: number;
}

export interface ChartPoint {
  x: number;
  y: number;
  count: number;
  sats: number;
  label: string;
  fullLabel: string;
}

export const VIEW_W = 360;
export const VIEW_H = 92;
const PAD_TOP = 10;
const PAD_BOTTOM = 20;
const PAD_RIGHT = 10;
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM;
const BASELINE_Y = PAD_TOP + PLOT_H;
const HOUR_MS = 3600 * 1000;

/** The narrowest the chart is laid out at; narrower, it scales down. */
export const MIN_VIEW_W = 280;

/**
 * @param viewW the drawing's width in user units. The web card passes its rendered width so
 * one unit is one pixel and labels and strokes keep their size however wide the card is;
 * the default is Sidecar's 360.
 */
export function chartLayout(yMax: number, viewW: number = VIEW_W): ChartLayout {
  const w = Number.isFinite(viewW) ? Math.max(MIN_VIEW_W, Math.round(viewW)) : VIEW_W;
  const padLeft = yMax >= 100 ? 30 : 24;
  const plotW = w - padLeft - PAD_RIGHT;
  return {
    viewW: w,
    viewH: VIEW_H,
    padLeft,
    padRight: PAD_RIGHT,
    padTop: PAD_TOP,
    padBottom: PAD_BOTTOM,
    plotW,
    plotH: PLOT_H,
    baselineY: BASELINE_Y
  };
}

export function computeYTicks(maxCount: number): { yMax: number; ticks: number[] } {
  const m = Number.isFinite(maxCount) ? Math.max(0, Math.floor(maxCount)) : 0;
  if (m <= 1) return { yMax: 1, ticks: [0, 1] };
  if (m === 2) return { yMax: 2, ticks: [0, 1, 2] };
  const step = Math.ceil(m / 2);
  const yMax = step * 2;
  return { yMax, ticks: [0, step, yMax] };
}

export function xTickIndices(period: ActivityPeriod): number[] {
  return period === '7d' ? [0, 1, 2, 3, 4, 5, 6] : [0, 6, 12, 18, 23];
}

export function formatCompactSats(sats: number, fmtNum: (n: number) => string): string {
  const n = Number.isFinite(sats) && sats > 0 ? Math.floor(sats) : 0;
  if (n < 1000) return fmtNum(n);
  if (n < 1_000_000) {
    const scaled = (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '');
    return scaled + 'k';
  }
  const scaled = (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
  return scaled + 'M';
}

/** A counted noun: "1 reply", "30 replies", "500+ reactions". */
export function countLabel(noun: string, n: number, plus = false): string {
  const plural = /[^aeiou]y$/.test(noun) ? noun.slice(0, -1) + 'ies' : noun + 's';
  return `${n}${plus ? '+' : ''} ${n === 1 ? noun : plural}`;
}

function formatHourLabel(date: Date): string {
  const h = date.getHours();
  if (h === 0) return '12a';
  if (h < 12) return h + 'a';
  if (h === 12) return '12p';
  return h - 12 + 'p';
}

function formatHourRange(startMs: number, endMs: number): string {
  const opts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  return (
    new Date(startMs).toLocaleTimeString(undefined, opts) +
    ' \u2013 ' +
    new Date(endMs).toLocaleTimeString(undefined, opts)
  );
}

function formatDayShort(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: 'short' });
}

function formatDayFull(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export function buildActivitySeries(
  events: ActivityEvent[],
  period: ActivityPeriod,
  nowSec: number
): ActivitySeries {
  const rng: ActivityPeriod = period === '7d' ? '7d' : '24h';
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  const buckets: ActivityBucket[] = [];

  if (rng === '24h') {
    const anchor = new Date(now * 1000);
    anchor.setMinutes(0, 0, 0);
    const anchorMs = anchor.getTime();
    for (let i = 0; i < 24; i++) {
      const startMs = anchorMs - (23 - i) * HOUR_MS;
      const endMs = startMs + HOUR_MS;
      buckets.push({
        startSec: Math.floor(startMs / 1000),
        endSec: Math.floor(endMs / 1000),
        label: formatHourLabel(new Date(startMs)),
        fullLabel: formatHourRange(startMs, endMs),
        count: 0,
        sats: 0
      });
    }
  } else {
    const anchor = new Date(now * 1000);
    const y = anchor.getFullYear();
    const m = anchor.getMonth();
    const day = anchor.getDate();
    for (let i = 0; i < 7; i++) {
      const startDate = new Date(y, m, day - (6 - i), 0, 0, 0, 0);
      const endDate = new Date(y, m, day - (5 - i), 0, 0, 0, 0);
      buckets.push({
        startSec: Math.floor(startDate.getTime() / 1000),
        endSec: Math.floor(endDate.getTime() / 1000),
        label: formatDayShort(startDate),
        fullLabel: formatDayFull(startDate),
        count: 0,
        sats: 0
      });
    }
  }

  const windowStart = buckets[0].startSec;
  const windowEnd = buckets[buckets.length - 1].endSec;
  const seen = new Set<string>();
  let totalCount = 0;
  let totalSats = 0;

  for (const e of Array.isArray(events) ? events : []) {
    if (!e) continue;
    if (e.id) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
    }
    const ts = e.createdAt;
    if (!Number.isFinite(ts) || ts < windowStart || ts >= windowEnd) continue;
    // Scan buckets directly (7 or 24 entries) so DST 23h/25h days bucket accurately.
    let hit: ActivityBucket | null = null;
    for (const b of buckets) {
      if (ts >= b.startSec && ts < b.endSec) {
        hit = b;
        break;
      }
    }
    if (!hit) continue;
    const sats = Number.isFinite(e.sats) && e.sats > 0 ? Math.floor(e.sats) : 0;
    hit.count += 1;
    hit.sats += sats;
    totalCount += 1;
    totalSats += sats;
  }

  let maxCount = 0;
  let maxSats = 0;
  for (const b of buckets) {
    if (b.count > maxCount) maxCount = b.count;
    if (b.sats > maxSats) maxSats = b.sats;
  }

  return { period: rng, buckets, totalCount, totalSats, maxCount, maxSats };
}

/** One series per line this tab draws, from the notifications the tab's list shows. */
export function buildChartSeries(
  notifications: Notification[],
  mode: ActivityChartMode,
  period: ActivityPeriod,
  nowSec: number
): Partial<Record<ActivitySeriesKey, ActivitySeries>> {
  const events: Record<ActivitySeriesKey, ActivityEvent[]> = {
    zaps: [],
    replies: [],
    mentions: [],
    reactions: []
  };
  for (const n of notifications) {
    const key = chartSeriesOf(mode, n.type);
    if (!key) continue;
    events[key].push({
      id: n.id,
      createdAt: n.createdAt,
      sats: key === 'zaps' ? (n.amount ?? 0) : 0
    });
  }
  const out: Partial<Record<ActivitySeriesKey, ActivitySeries>> = {};
  for (const key of chartSeriesKeys(mode))
    out[key] = buildActivitySeries(events[key], period, nowSec);
  return out;
}

export interface ActivitySeriesMark {
  series: ActivityFetchSeries;
  at: number;
}

/**
 * Where each series' counts become complete, as { series: unix seconds }; absent or 0 is a
 * complete window. A relay that answered a filter with the full `limit` sent its newest
 * events and stopped, so it only speaks for the time since its oldest one. Counted per relay
 * on every copy it sent, never on the merged set: three relays of 200 different events each
 * are a complete week, not a capped one.
 *
 * @param perRelay for each relay, the ids of every copy it sent
 * @param seen id to the series and time of the event
 */
export function chartHorizon(
  perRelay: Iterable<Set<string>>,
  seen: ReadonlyMap<string, ActivitySeriesMark>,
  limit: number
): Partial<Record<ActivityFetchSeries, number>> {
  const out: Partial<Record<ActivityFetchSeries, number>> = {};
  for (const ids of perRelay) {
    const bySeries = new Map<ActivityFetchSeries, { n: number; oldest: number }>();
    for (const id of ids) {
      const e = seen.get(id);
      if (!e) continue;
      const b = bySeries.get(e.series) ?? { n: 0, oldest: Infinity };
      b.n++;
      if (e.at < b.oldest) b.oldest = e.at;
      bySeries.set(e.series, b);
    }
    for (const [series, b] of bySeries) {
      if (b.n >= limit && b.oldest > (out[series] ?? 0)) out[series] = b.oldest;
    }
  }
  return out;
}

/** The first bucket a series counts in full: one starting at or after its horizon. */
export function firstFullBucket(series: ActivitySeries, horizon: number): number {
  const i = series.buckets.findIndex((b) => b.startSec >= horizon);
  return i < 0 ? series.buckets.length : i;
}

/** A count that reaches back past the horizon is at least that much. */
export function isAtLeast(horizon: number | undefined, fromSec: number): boolean {
  return (horizon ?? 0) > fromSec;
}

// Fritsch-Carlson monotone cubic Hermite spline.
// Smooth curves between buckets without ever dipping below baselineY on flat-zero runs.
export function buildSmoothSplinePaths(
  points: ChartPoint[],
  baselineY: number
): { linePath: string; areaPath: string } {
  const n = Array.isArray(points) ? points.length : 0;
  if (n === 0) return { linePath: '', areaPath: '' };
  const fmt = (v: number) => Number(v).toFixed(2);
  if (n === 1) {
    return { linePath: 'M ' + fmt(points[0].x) + ' ' + fmt(points[0].y), areaPath: '' };
  }

  const deltas = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    deltas[i] = dx === 0 ? 0 : (points[i + 1].y - points[i].y) / dx;
  }

  const tangents = new Array<number>(n);
  tangents[0] = deltas[0];
  tangents[n - 1] = deltas[n - 2];
  for (let i = 1; i < n - 1; i++) {
    tangents[i] = deltas[i - 1] * deltas[i] <= 0 ? 0 : (deltas[i - 1] + deltas[i]) / 2;
  }

  for (let i = 0; i < n - 1; i++) {
    const d = deltas[i];
    if (d === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = tangents[i] / d;
    const beta = tangents[i + 1] / d;
    const r2 = alpha * alpha + beta * beta;
    if (r2 > 9) {
      const scale = 3 / Math.sqrt(r2);
      tangents[i] = scale * alpha * d;
      tangents[i + 1] = scale * beta * d;
    }
  }

  // Clamp endpoint tangents against adjacent slopes so endpoints never overshoot baselineY.
  if (deltas[0] === 0) {
    tangents[0] = 0;
  } else if (Math.abs(tangents[0]) > Math.abs(3 * deltas[0])) {
    tangents[0] = 3 * deltas[0];
  }
  const lastD = deltas[n - 2];
  if (lastD === 0) {
    tangents[n - 1] = 0;
  } else if (Math.abs(tangents[n - 1]) > Math.abs(3 * lastD)) {
    tangents[n - 1] = 3 * lastD;
  }

  let linePath = 'M ' + fmt(points[0].x) + ' ' + fmt(points[0].y);
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const dx = (p1.x - p0.x) / 3;
    const cp1x = p0.x + dx;
    const cp1y = p0.y + tangents[i] * dx;
    const cp2x = p1.x - dx;
    const cp2y = p1.y - tangents[i + 1] * dx;
    linePath +=
      ' C ' +
      fmt(cp1x) +
      ' ' +
      fmt(cp1y) +
      ', ' +
      fmt(cp2x) +
      ' ' +
      fmt(cp2y) +
      ', ' +
      fmt(p1.x) +
      ' ' +
      fmt(p1.y);
  }

  const first = points[0];
  const last = points[n - 1];
  const base = fmt(baselineY);
  const areaPath =
    linePath + ' L ' + fmt(last.x) + ' ' + base + ' L ' + fmt(first.x) + ' ' + base + ' Z';

  return { linePath, areaPath };
}

export function plotPoints(
  series: ActivitySeries,
  layout: ChartLayout,
  yMax: number
): ChartPoint[] {
  const buckets = series?.buckets ?? [];
  const n = buckets.length;
  if (!n) return [];
  const maxY = yMax > 0 ? yMax : 1;
  const stepX = n > 1 ? layout.plotW / (n - 1) : 0;
  return buckets.map((b, i) => ({
    x: layout.padLeft + i * stepX,
    y: layout.baselineY - (b.count / maxY) * layout.plotH,
    count: b.count,
    sats: b.sats,
    label: b.label,
    fullLabel: b.fullLabel
  }));
}

export function nearestBucketIndex(svgX: number, bucketCount: number, layout: ChartLayout): number {
  if (!bucketCount || bucketCount <= 1) return 0;
  const clamped = Math.max(layout.padLeft, Math.min(layout.padLeft + layout.plotW, svgX));
  const ratio = layout.plotW > 0 ? (clamped - layout.padLeft) / layout.plotW : 0;
  return Math.max(0, Math.min(bucketCount - 1, Math.round(ratio * (bucketCount - 1))));
}
