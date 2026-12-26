/** Reports are counted, urgent ones stay apart and first, and closing one can't hide a later one. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { recordReadsReview, type ReadsModerationKV } from './moderation.server';
import {
  countOpenReports,
  handleReport,
  moreReportNotes,
  readReportQueue,
  reopenReport
} from './reportQueue.server';

const POST = '1'.repeat(64);
const OTHER_POST = '2'.repeat(64);
const AUTHOR = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const ADMIN = 'c'.repeat(64);
const DAY = 24 * 60 * 60;

function storage() {
  const rows = new Map<string, { value: string; metadata?: unknown; ttl?: number }>();
  let gets = 0;
  const kv = {
    get: async (key: string) => {
      gets += 1;
      return rows.get(key)?.value ?? null;
    },
    put: async (
      key: string,
      value: string,
      options?: { expirationTtl?: number; metadata?: unknown }
    ) => {
      rows.set(key, { value, metadata: options?.metadata, ttl: options?.expirationTtl });
    },
    delete: async (key: string) => {
      rows.delete(key);
    },
    // Pages of 1,000, as KV has.
    list: async ({ prefix = '', cursor = '' }: { prefix?: string; cursor?: string } = {}) => {
      const all = [...rows].filter(([key]) => key.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      const more = from + 1000 < all.length;
      return {
        keys: all
          .slice(from, from + 1000)
          .map(([name, { metadata }]) => ({ name, ...(metadata ? { metadata } : {}) })),
        list_complete: !more,
        cursor: more ? String(from + 1000) : undefined
      };
    }
  } satisfies ReadsModerationKV;
  return { ...kv, rows, gets: () => gets };
}
let kv: ReturnType<typeof storage>;

const report = (reason: string, over: Record<string, string | true> = {}) =>
  recordReadsReview(kv, { kind: 'report', eventId: POST, pubkey: AUTHOR, reason, ...over }, 'x');
const pass = (seconds = 1) => vi.setSystemTime(Date.now() + seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2027-01-05T12:00:00.000Z'));
  kv = storage();
});
afterEach(() => vi.useRealTimers());

describe('counting', () => {
  it('puts reports of one post in one item, even when they arrive together', async () => {
    await Promise.all([report('spam'), report('spam'), report('harassment', { details: 'rude' })]);
    const { open } = await readReportQueue(kv);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      count: 3,
      reasons: { spam: 2, harassment: 1 },
      notes: [{ reason: 'harassment', text: 'rude' }],
      moreNotes: 0
    });
  });

  it('keeps other posts, other authors and the person apart', async () => {
    await report('spam');
    await report('spam', { eventId: OTHER_POST });
    await report('spam', { pubkey: OTHER });
    await report('spam', { eventId: '' });
    for (const naddr of ['naddr1aaaaaaaaaaaa', 'naddr1bbbbbbbbbbbb']) {
      await report('spam', { eventId: '', naddr });
    }
    expect((await readReportQueue(kv)).open.map((i) => i.count)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('knows the first and the last, and shows the newest notes', async () => {
    const first = new Date().toISOString();
    for (let i = 0; i < 5; i++) {
      await report('spam', { details: `note ${i}` });
      pass();
    }
    const [item] = (await readReportQueue(kv)).open;
    expect(item.first).toBe(first);
    expect(item.last).toBe('2027-01-05T12:00:04.000Z');
    expect(item.notes.map((n) => n.text)).toEqual(['note 4', 'note 3', 'note 2']);
    expect(item.moreNotes).toBe(2);
  });

  it('can show every note, however many came after it', async () => {
    await report('child_safety', { details: 'the real note' });
    for (let i = 0; i < 250; i++) {
      pass();
      await report('illegal', { details: `junk ${i}` });
    }
    const [{ id, last, notes, moreNotes }] = (await readReportQueue(kv)).open;
    expect([notes.length, moreNotes]).toEqual([3, 248]);
    pass();
    await report('illegal', { details: 'newer than the page' });

    const next = await moreReportNotes(kv, { id, upTo: last, skip: 3 });
    expect([next!.notes.length, next!.moreNotes]).toEqual([200, 48]);
    expect(next!.notes[0].text).toBe('junk 246');
    const end = await moreReportNotes(kv, { id, upTo: last, skip: 203 });
    expect([end!.notes.length, end!.moreNotes]).toEqual([48, 0]);
    expect(end!.notes[47]).toMatchObject({ reason: 'child_safety', text: 'the real note' });

    for (const skip of [undefined, -1, '3']) {
      expect(await moreReportNotes(kv, { id, upTo: last, skip })).toBeNull();
    }
  });

  it("doesn't take a keyword hit for a report", async () => {
    const hit = { kind: 'keyword', eventId: POST, pubkey: AUTHOR, matchedTerm: 'x' } as const;
    expect((await recordReadsReview(kv, hit, 'x')).duplicate).toBeUndefined();
    expect((await recordReadsReview(kv, hit, 'x')).duplicate).toBe(true);
    const { open, hits } = await readReportQueue(kv);
    expect(open).toEqual([]);
    expect(hits).toMatchObject([{ pubkey: AUTHOR, matchedTerm: 'x' }]);
    expect(await countOpenReports(kv)).toEqual({ open: 0, urgent: 0, incomplete: false });
  });
});

describe('urgent reports', () => {
  it('come first, child safety before illegal content, whatever is newer', async () => {
    await report('child_safety');
    pass();
    await report('illegal', { eventId: OTHER_POST });
    pass();
    await report('spam', { eventId: '3'.repeat(64) });
    const { open } = await readReportQueue(kv);
    expect(open.map((i) => Object.keys(i.reasons)[0])).toEqual(['child_safety', 'illegal', 'spam']);
    expect(open.map((i) => i.urgent)).toEqual([true, true, false]);
  });

  it("aren't lost behind an earlier report of the same post, or closed with it", async () => {
    await report('spam');
    pass();
    await report('child_safety');
    const { open } = await readReportQueue(kv);
    expect(open.map((i) => i.urgent)).toEqual([true, false]);
    await handleReport(kv, { id: open[1].id, upTo: new Date().toISOString(), seen: 1, by: ADMIN });
    expect((await readReportQueue(kv)).open.map((i) => i.id)).toEqual([open[0].id]);
  });

  it('are all there with thousands of others, without reading each row', async () => {
    await report('child_safety');
    for (let i = 0; i < 2500; i++) {
      pass();
      await report('spam', { eventId: i.toString(16).padStart(64, '0') });
    }
    const queue = await readReportQueue(kv);
    expect(queue.open[0].urgent).toBe(true);
    expect(queue.open).toHaveLength(300);
    expect(queue).toMatchObject({ openTotal: 2501, incomplete: false });
    expect(kv.gets()).toBe(0);
  });
});

describe('handling', () => {
  const only = async () => {
    const { open, handled } = await readReportQueue(kv);
    expect(open.length + handled.length).toBe(1);
    return open[0] ?? handled[0];
  };

  it('moves an item out of the open list, with who and when', async () => {
    await report('spam');
    pass(60);
    const { id, last } = await only();
    expect(await handleReport(kv, { id, upTo: last, seen: 1, by: ADMIN })).toEqual({
      by: ADMIN,
      at: '2027-01-05T12:01:00.000Z'
    });
    expect(await only()).toMatchObject({
      open: false,
      count: 1,
      handled: { by: ADMIN, at: '2027-01-05T12:01:00.000Z' }
    });
    expect((await countOpenReports(kv)).open).toBe(0);
  });

  it('a report the admin had not seen keeps it open', async () => {
    await report('illegal');
    const { id, last } = await only();
    pass();
    await report('illegal');
    pass();
    await handleReport(kv, { id, upTo: last, seen: 1, by: ADMIN });
    expect(await only()).toMatchObject({ open: true, count: 2, handled: { by: ADMIN } });
    expect(await countOpenReports(kv)).toEqual({ open: 1, urgent: 1, incomplete: false });
  });

  it('a report the listing was slow to show keeps it open', async () => {
    await report('child_safety');
    const [[key, row]] = [...kv.rows];
    kv.rows.delete(key);
    pass(20);
    await report('illegal');
    const { id, last, count } = await only();
    pass();
    await handleReport(kv, { id, upTo: last, seen: count, by: ADMIN });
    expect((await only()).open).toBe(false);

    kv.rows.set(key, row);
    const item = await only();
    expect(item).toMatchObject({ open: true, reasons: { child_safety: 1, illegal: 1 } });
    expect(await countOpenReports(kv)).toEqual({ open: 1, urgent: 1, incomplete: false });
    await handleReport(kv, { id, upTo: item.last, seen: item.count, by: ADMIN });
    expect((await only()).open).toBe(false);
  });

  it('can be undone', async () => {
    await report('spam');
    const { id, last } = await only();
    await handleReport(kv, { id, upTo: last, seen: 1, by: ADMIN });
    expect(await reopenReport(kv, id)).toBe(true);
    const item = await only();
    expect(item.open).toBe(true);
    expect(item.handled).toBeUndefined();
  });

  it('is kept as long as the reports it closes', async () => {
    await report('spam');
    await report('illegal');
    for (const { id, last } of (await readReportQueue(kv)).open) {
      await handleReport(kv, { id, upTo: last, seen: 1, by: ADMIN });
    }
    const kept = [...kv.rows].filter(([key]) => key.startsWith('reads_mod:handled:'));
    expect(Object.fromEntries(kept.map(([key, { ttl }]) => [key.split(':')[2], ttl]))).toEqual({
      urgent: undefined,
      other: 90 * DAY
    });
  });

  it("refuses what isn't a report, a time in the future or another form of time", async () => {
    await report('spam');
    const { id, last } = await only();
    for (const [badId, upTo] of [
      ['other:x', last],
      [undefined, last],
      [`admin:${'1'.repeat(64)}`, last],
      [id, '2999-01-01T00:00:00.000Z'],
      [id, '9'],
      [id, '2027-01-05'],
      [id, undefined]
    ]) {
      expect(await handleReport(kv, { id: badId, upTo, seen: 1, by: ADMIN })).toBeNull();
    }
    for (const seen of [undefined, 0, -1, 1.5, '1', NaN]) {
      expect(await handleReport(kv, { id, upTo: last, seen, by: ADMIN })).toBeNull();
    }
    expect(await reopenReport(kv, '../x')).toBe(false);
    expect((await only()).open).toBe(true);
  });
});

describe('reports from before this', () => {
  const old = (n: number, reason = 'spam') => {
    const createdAt = new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();
    const log = { kind: 'report', eventId: POST, pubkey: AUTHOR, naddr: '', reason, createdAt };
    const prefix = reason === 'illegal' ? 'reads_mod:illegal:' : 'reads_mod:log:';
    kv.rows.set(`${prefix}${createdAt}:x`, {
      value: JSON.stringify({ ...log, details: `old ${n}`, ipHash: '' })
    });
  };

  it('are counted with the new ones', async () => {
    old(1);
    await report('spam');
    expect((await readReportQueue(kv)).open).toMatchObject([
      { count: 2, notes: [{ text: 'old 1' }] }
    ]);
  });

  it('are read up to a limit, urgent ones first, and the page is told', async () => {
    old(0, 'illegal');
    for (let i = 1; i <= 400; i++) old(i);
    const queue = await readReportQueue(kv);
    expect(queue.incomplete).toBe(true);
    expect(queue.open.map((i) => [i.urgent, i.count])).toEqual([
      [true, 1],
      [false, 399]
    ]);
    // The daily count has room for more.
    expect(await countOpenReports(kv)).toEqual({ open: 2, urgent: 1, incomplete: false });
  });
});

it("a queue that can't be read isn't shown as an empty one", async () => {
  const broken = {
    ...kv,
    list: async () => {
      throw new Error('KV is down');
    }
  };
  await expect(readReportQueue(broken)).rejects.toThrow('KV is down');
  await expect(countOpenReports(broken)).rejects.toThrow('KV is down');
});

it('counts the apps the reports came from', async () => {
  for (const app of ['web', 'web', 'ios', '']) {
    await report('spam', app ? { app } : {});
    pass();
  }
  expect((await readReportQueue(kv)).open).toMatchObject([{ count: 4, apps: { web: 2, ios: 1 } }]);
});

it('shows a checked address before any other, whichever came first', async () => {
  const checked = { naddr: 'naddr1qqqqqqqqqqqq', addressChecked: true as const };
  const orders = [
    [{ naddr: 'naddr1pppppppppppp' }, checked],
    [checked, { naddr: 'naddr1pppppppppppp' }],
    [checked, {}]
  ];
  for (const reports of orders) {
    kv = storage();
    for (const over of reports) {
      await report('spam', over);
      pass();
    }
    expect((await readReportQueue(kv)).open).toMatchObject([{ ...checked, count: 2 }]);
  }
});
