import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_SERIES,
  buildActivitySeries,
  buildChartSeries,
  buildSmoothSplinePaths,
  chartHorizon,
  chartLayout,
  chartSeriesKeys,
  FETCH_SERIES_OF,
  MIN_VIEW_W,
  chartSeriesOf,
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
  type ActivityEvent
} from './notificationActivityChart';
import type { Notification } from './notificationStore';

const HOUR = 3600;
const DAY = 24 * HOUR;
// Wed 2026-12-09 14:30:45 in the test runner's local time.
const NOW = Math.floor(new Date(2026, 11, 9, 14, 30, 45).getTime() / 1000);
const localSec = (y: number, m: number, d: number, h = 0, min = 0, s = 0) =>
  Math.floor(new Date(y, m, d, h, min, s).getTime() / 1000);

const ev = (id: string, createdAt: number, sats = 0): ActivityEvent => ({ id, createdAt, sats });

function note(id: string, createdAt: number, type: Notification['type'] = 'comment'): Notification {
  return { id, type, fromPubkey: 'b'.repeat(64), createdAt, read: false };
}

describe('buildActivitySeries', () => {
  it('24h: 24 hourly buckets ending on the hour in progress', () => {
    const s = buildActivitySeries([], '24h', NOW);
    expect(s.buckets).toHaveLength(24);
    expect(s.buckets[23].startSec).toBe(localSec(2026, 11, 9, 14));
    expect(s.buckets[23].endSec).toBe(localSec(2026, 11, 9, 15));
    expect(s.buckets[0].startSec).toBe(localSec(2026, 11, 8, 15));
    expect(s.buckets[0].label).toBe('3p');
    expect(s.buckets[0].fullLabel).toBe(
      new Date(s.buckets[0].startSec * 1000).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit'
      }) +
        ' \u2013 ' +
        new Date(s.buckets[0].endSec * 1000).toLocaleTimeString(undefined, {
          hour: 'numeric',
          minute: '2-digit'
        })
    );
    expect(s.totalCount).toBe(0);
    expect(s.maxCount).toBe(0);
  });

  it('24h: an event lands in its hour, and the window starts at the first bucket', () => {
    const events = [
      ev('now', NOW),
      ev('an-hour-ago', NOW - 70 * 60),
      ev('at-the-window-start', localSec(2026, 11, 8, 15)),
      ev('just-before', localSec(2026, 11, 8, 15) - 1)
    ];
    const s = buildActivitySeries(events, '24h', NOW);
    expect(s.buckets.map((b) => b.count)).toEqual([
      1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1
    ]);
    expect(s.totalCount).toBe(3);
  });

  it('counts each event once, by id', () => {
    const s = buildActivitySeries([ev('a', NOW), ev('a', NOW), ev('b', NOW, 210)], '24h', NOW);
    expect(s.totalCount).toBe(2);
    expect(s.totalSats).toBe(210);
    expect(s.buckets[23].count).toBe(2);
    expect(s.maxSats).toBe(210);
  });

  it('7d: seven local days, the last one today', () => {
    const events = [
      ev('today', NOW),
      ev('three-days-ago', localSec(2026, 11, 6, 12)),
      ev('five-days-ago', localSec(2026, 11, 4, 23, 59)),
      ev('last-night', localSec(2026, 11, 9) - 1),
      ev('before-the-week', localSec(2026, 11, 2, 23, 59))
    ];
    const s = buildActivitySeries(events, '7d', NOW);
    expect(s.buckets).toHaveLength(7);
    expect(s.buckets.map((b) => b.count)).toEqual([0, 1, 0, 1, 0, 1, 1]);
    expect(s.buckets[0].startSec).toBe(localSec(2026, 11, 3));
    expect(s.buckets[6].endSec).toBe(localSec(2026, 11, 10));
    expect(s.buckets[6].label).toBe(
      new Date(2026, 11, 9).toLocaleDateString(undefined, { weekday: 'short' })
    );
    expect(s.totalCount).toBe(4);
  });
});

describe('axis, layout and formatting', () => {
  it('y ticks', () => {
    expect(computeYTicks(0)).toEqual({ yMax: 1, ticks: [0, 1] });
    expect(computeYTicks(1)).toEqual({ yMax: 1, ticks: [0, 1] });
    expect(computeYTicks(2)).toEqual({ yMax: 2, ticks: [0, 1, 2] });
    expect(computeYTicks(3)).toEqual({ yMax: 4, ticks: [0, 2, 4] });
    expect(computeYTicks(5)).toEqual({ yMax: 6, ticks: [0, 3, 6] });
    expect(computeYTicks(100)).toEqual({ yMax: 100, ticks: [0, 50, 100] });
    expect(computeYTicks(101)).toEqual({ yMax: 102, ticks: [0, 51, 102] });
    expect(computeYTicks(Number.NaN)).toEqual({ yMax: 1, ticks: [0, 1] });
  });

  it('lays out at the width it is drawn, never narrower than the minimum', () => {
    expect(chartLayout(6, 640)).toMatchObject({ viewW: 640, plotW: 640 - 24 - 10, viewH: 92 });
    expect(chartLayout(6, 200).viewW).toBe(MIN_VIEW_W);
    expect(chartLayout(6, Number.NaN).viewW).toBe(360);
  });

  it('layout widens for three-digit tops', () => {
    expect(chartLayout(6)).toMatchObject({
      viewW: 360,
      viewH: 92,
      padLeft: 24,
      padRight: 10,
      padTop: 10,
      padBottom: 20,
      baselineY: 72
    });
    expect(chartLayout(100)).toMatchObject({ padLeft: 30, plotW: 320 });
    expect(chartLayout(6).plotW).toBe(326);
  });

  it('points span the plot, zero on the baseline, the top at padTop', () => {
    const s = buildActivitySeries([ev('a', NOW), ev('b', NOW), ev('c', NOW - HOUR)], '24h', NOW);
    const layout = chartLayout(2);
    const pts = plotPoints(s, layout, 2);
    expect(pts).toHaveLength(24);
    expect(pts[0].x).toBe(layout.padLeft);
    expect(pts[23].x).toBeCloseTo(layout.padLeft + layout.plotW, 5);
    expect(pts[5].y).toBe(layout.baselineY);
    expect(pts[22].y).toBe(layout.baselineY - layout.plotH / 2);
    expect(pts[23].y).toBe(layout.padTop);
    expect(nearestBucketIndex(layout.padLeft - 50, 24, layout)).toBe(0);
    expect(nearestBucketIndex(9999, 24, layout)).toBe(23);
    expect(nearestBucketIndex(layout.padLeft + layout.plotW * 0.51, 24, layout)).toBe(12);
    expect(xTickIndices('24h')).toEqual([0, 6, 12, 18, 23]);
    expect(xTickIndices('7d')).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('compact sats', () => {
    const whole = (n: number) => n.toLocaleString();
    expect(formatCompactSats(0, whole)).toBe('0');
    expect(formatCompactSats(999, whole)).toBe('999');
    expect(formatCompactSats(1000, whole)).toBe('1k');
    expect(formatCompactSats(1500, whole)).toBe('1.5k');
    expect(formatCompactSats(100_000, whole)).toBe('100k');
    expect(formatCompactSats(999_999, whole)).toBe('1000k');
    expect(formatCompactSats(1_000_000, whole)).toBe('1M');
    expect(formatCompactSats(1_230_000, whole)).toBe('1.23M');
  });

  it('counted nouns', () => {
    expect(countLabel('reply', 1)).toBe('1 reply');
    expect(countLabel('reply', 30)).toBe('30 replies');
    expect(countLabel('reaction', 500, true)).toBe('500+ reactions');
    expect(countLabel('zap', 2)).toBe('2 zaps');
    expect(countLabel('note', 0)).toBe('0 notes');
  });
});

describe('the line', () => {
  const layout = chartLayout(4);

  it('is empty without points, a spot with one', () => {
    expect(buildSmoothSplinePaths([], layout.baselineY)).toEqual({ linePath: '', areaPath: '' });
    expect(buildSmoothSplinePaths([{ x: 24, y: 72 } as never], layout.baselineY)).toEqual({
      linePath: 'M 24.00 72.00',
      areaPath: ''
    });
  });

  it('never rises above or sinks below the buckets it joins', () => {
    // A flat run, a spike, and a fall: a plain cubic would overshoot all three.
    const counts = [0, 0, 0, 4, 0, 0, 2, 1, 1, 0, 3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0];
    const s = buildActivitySeries(
      counts.flatMap((c, i) =>
        Array.from({ length: c }, (_, k) =>
          ev(`${i}-${k}`, localSec(2026, 11, 8, 15) + i * HOUR + 60)
        )
      ),
      '24h',
      NOW
    );
    const { linePath, areaPath } = buildSmoothSplinePaths(
      plotPoints(s, layout, s.maxCount),
      layout.baselineY
    );
    expect(linePath.startsWith('M ')).toBe(true);
    expect(linePath.split(' C ')).toHaveLength(24);

    // Read each segment back and sample its Bézier: y must stay between its endpoints.
    const nums = linePath.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    const xs: number[] = [nums[0]];
    const ys: number[] = [nums[1]];
    for (let i = 2; i + 5 < nums.length + 0; i += 6) {
      const [cp1x, cp1y, cp2x, cp2y, x, y] = nums.slice(i, i + 6);
      const x0 = xs[xs.length - 1];
      const y0 = ys[ys.length - 1];
      for (let t = 0.02; t < 1; t += 0.02) {
        const u = 1 - t;
        const by = u * u * u * y0 + 3 * u * u * t * cp1y + 3 * u * t * t * cp2y + t * t * t * y;
        const bx = u * u * u * x0 + 3 * u * u * t * cp1x + 3 * u * t * t * cp2x + t * t * t * x;
        expect(by).toBeGreaterThanOrEqual(Math.min(y0, y) - 0.01);
        expect(by).toBeLessThanOrEqual(Math.max(y0, y) + 0.01);
        expect(bx).toBeGreaterThanOrEqual(x0 - 0.01);
      }
      xs.push(x);
      ys.push(y);
    }
    // The flat-zero start and end sit on the baseline.
    expect(ys[0]).toBe(layout.baselineY);
    expect(ys[ys.length - 1]).toBe(layout.baselineY);
    // The area closes along the baseline.
    expect(areaPath.startsWith(linePath)).toBe(true);
    expect(areaPath.endsWith('Z')).toBe(true);
  });
});

describe('what each tab charts', () => {
  it('titles', () => {
    const titles: Record<ActivityChartMode, string> = {
      all: 'Activity',
      zaps: 'Zap activity',
      replies: 'Reply activity',
      mentions: 'Note activity',
      reactions: 'Reaction activity'
    };
    for (const mode of Object.keys(titles) as ActivityChartMode[])
      expect(chartTitle(mode)).toBe(titles[mode]);
  });

  it('series membership follows the tab', () => {
    // One line per tab, in the tabs' order.
    const lines = ['zaps', 'replies', 'mentions', 'reactions'];
    expect(chartSeriesKeys('all')).toEqual(lines);
    expect([...ACTIVITY_SERIES]).toEqual(lines);
    // In All each kind of row has one line: replies and mentions apart.
    expect(chartSeriesOf('all', 'comment')).toBe('replies');
    expect(chartSeriesOf('all', 'mention')).toBe('mentions');
    expect(chartSeriesOf('all', 'reaction')).toBe('reactions');
    expect(chartSeriesOf('all', 'repost')).toBe('reactions');
    expect(chartSeriesOf('all', 'zap')).toBe('zaps');
    expect(chartSeriesKeys('replies')).toEqual(['replies']);
    expect(chartSeriesOf('replies', 'comment')).toBe('replies');
    expect(chartSeriesOf('replies', 'mention')).toBeNull();
    // The Mentions tab lists replies too, so its line counts them.
    expect(chartSeriesOf('mentions', 'mention')).toBe('mentions');
    expect(chartSeriesOf('mentions', 'comment')).toBe('mentions');
    expect(chartSeriesOf('reactions', 'reaction')).toBe('reactions');
    expect(chartSeriesOf('reactions', 'repost')).toBe('reactions');
    expect(chartSeriesOf('reactions', 'comment')).toBeNull();
    expect(chartSeriesOf('zaps', 'zap')).toBe('zaps');
    expect(chartSeriesOf('zaps', 'comment')).toBeNull();
    // Replies and mentions share the notes filter's relay cap.
    expect(FETCH_SERIES_OF).toEqual({
      zaps: 'zaps',
      replies: 'notes',
      mentions: 'notes',
      reactions: 'reactions'
    });
  });

  it('a week of zaps, replies, mentions and reactions, counted per tab', () => {
    const n = (id: string, createdAt: number, type: Notification['type'], amount?: number) => ({
      ...note(id, createdAt, type),
      ...(amount !== undefined ? { amount } : {})
    });
    const items: Notification[] = [
      // 30 replies today, one three days ago.
      ...Array.from({ length: 30 }, (_, i) =>
        n(`r${i}`, localSec(2026, 11, 9, 10) + i * 60, 'comment')
      ),
      n('r-old', localSec(2026, 11, 6, 12), 'comment'),
      // Four reactions and a repost today, one reaction five days ago.
      ...Array.from({ length: 4 }, (_, i) =>
        n(`x${i}`, localSec(2026, 11, 9, 11) + i * 30, 'reaction')
      ),
      n('repost', localSec(2026, 11, 9, 11, 5), 'repost'),
      n('x-old', localSec(2026, 11, 4, 12), 'reaction'),
      // Three mentions today.
      ...Array.from({ length: 3 }, (_, i) =>
        n(`m${i}`, localSec(2026, 11, 9, 9) + i * 60, 'mention')
      ),
      // Two zaps today.
      n('z0', localSec(2026, 11, 9, 12), 'zap', 210),
      n('z1', localSec(2026, 11, 9, 12, 5), 'zap', 1000)
    ];

    const day = buildChartSeries(items, 'all', '24h', NOW);
    expect(Object.fromEntries(Object.entries(day).map(([k, s]) => [k, s!.totalCount]))).toEqual({
      zaps: 2,
      replies: 30,
      mentions: 3,
      reactions: 5
    });
    expect(day.zaps!.totalSats).toBe(1210);

    const week = buildChartSeries(items, 'all', '7d', NOW);
    expect(Object.fromEntries(Object.entries(week).map(([k, s]) => [k, s!.totalCount]))).toEqual({
      zaps: 2,
      replies: 31,
      mentions: 3,
      reactions: 6
    });

    const replies = buildChartSeries(items, 'replies', '7d', NOW);
    expect(Object.keys(replies)).toEqual(['replies']);
    expect(replies.replies!.totalCount).toBe(31);

    // Mentions tab: its list holds mentions and replies, and so does its count.
    const mentions = buildChartSeries(items, 'mentions', '7d', NOW);
    expect(mentions.mentions!.totalCount).toBe(34);

    const reactions = buildChartSeries(items, 'reactions', '7d', NOW);
    expect(reactions.reactions!.totalCount).toBe(6);

    const zaps = buildChartSeries(items, 'zaps', '24h', NOW);
    expect(zaps.zaps!.totalCount).toBe(2);
    expect(zaps.zaps!.totalSats).toBe(1210);
  });
});

describe('where the week stops being complete', () => {
  const seen = (series: 'notes' | 'reactions', from: number, n: number) => {
    const m = new Map<string, { series: 'notes' | 'reactions'; at: number }>();
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = `${series}-${from}-${i}`;
      ids.push(id);
      m.set(id, { series, at: from + i * 30 });
    }
    return { marks: m, ids };
  };

  it('three relays of 200 different events are a complete week', () => {
    const a = seen('reactions', 1000, 200);
    const b = seen('reactions', 9000, 200);
    const c = seen('reactions', 20000, 200);
    const marks = new Map([...a.marks, ...b.marks, ...c.marks]);
    expect(chartHorizon([new Set(a.ids), new Set(b.ids), new Set(c.ids)], marks, 500)).toEqual({});
  });

  it('a relay that sent the full limit caps its series at its oldest event', () => {
    const capped = seen('reactions', 5000, 500);
    const small = seen('reactions', 100, 200);
    const notes = seen('notes', 100, 10);
    const marks = new Map([...capped.marks, ...small.marks, ...notes.marks]);
    const horizon = chartHorizon(
      [new Set([...capped.ids, ...notes.ids]), new Set(small.ids)],
      marks,
      500
    );
    expect(horizon).toEqual({ reactions: 5000 });
  });

  it('the latest start among capped relays wins, and each series stands alone', () => {
    const early = seen('reactions', 1000, 500);
    const late = seen('reactions', 4000, 500);
    const notes = seen('notes', 900, 500);
    const marks = new Map([...early.marks, ...late.marks, ...notes.marks]);
    const horizon = chartHorizon(
      [new Set(early.ids), new Set(late.ids), new Set(notes.ids)],
      marks,
      500
    );
    expect(horizon).toEqual({ reactions: 4000, notes: 900 });
  });

  it('the first bucket counted in full is the first starting at or after the horizon', () => {
    const s = buildActivitySeries([], '7d', NOW);
    expect(firstFullBucket(s, 0)).toBe(0);
    expect(firstFullBucket(s, s.buckets[0].startSec)).toBe(0);
    expect(firstFullBucket(s, s.buckets[3].startSec)).toBe(3);
    expect(firstFullBucket(s, s.buckets[3].startSec - 1)).toBe(3);
    expect(firstFullBucket(s, s.buckets[3].endSec)).toBe(4);
    expect(firstFullBucket(s, NOW + DAY)).toBe(7);
    expect(isAtLeast(undefined, 0)).toBe(false);
    expect(isAtLeast(5000, 1000)).toBe(true);
    expect(isAtLeast(5000, 5000)).toBe(false);
  });
});
