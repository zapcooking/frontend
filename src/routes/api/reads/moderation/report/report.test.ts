/** The answer to a report is what really happened to it, and illegal content stands apart. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));

const limit = vi.hoisted(() => ({ refused: null as unknown }));
vi.mock('$lib/rateCounter.server', () => ({ countRequest: vi.fn(async () => limit.refused) }));

import { POST } from './+server';
import { listReadsReviewLogs } from '$lib/reads/moderation.server';
import { READS_REPORT_REASONS } from '$lib/reads/reportReason';
import { submitReadsReport } from '$lib/reads/moderationClient';

const ID = '1'.repeat(64);
const AUTHOR = 'a'.repeat(64);

function storage() {
  const rows = new Map<string, string>();
  const expiry = new Map<string, number | undefined>();
  let failing = '';
  return {
    rows,
    expiry,
    failOn: (prefix: string) => (failing = prefix),
    async get(key: string) {
      return rows.get(key) ?? null;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      if (failing && key.startsWith(failing)) throw new Error('KV is down');
      rows.set(key, value);
      expiry.set(key, options?.expirationTtl);
    },
    async delete(key: string) {
      rows.delete(key);
    },
    async list({ prefix = '', limit: size = 1000, cursor = '' } = {}) {
      const all = [...rows.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      const more = from + size < all.length;
      return {
        keys: all.slice(from, from + size).map((name) => ({ name })),
        list_complete: !more,
        cursor: more ? String(from + size) : undefined
      };
    }
  };
}
let kv: ReturnType<typeof storage>;

function send(body: Record<string, unknown>, env: unknown = { GATED_CONTENT: kv }) {
  const request = new Request('http://localhost/x', {
    method: 'POST',
    body: JSON.stringify({ eventId: ID, pubkey: AUTHOR, ...body })
  });
  return POST({
    request,
    platform: { env },
    getClientAddress: () => '203.0.113.9'
  } as never) as Promise<Response>;
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  kv = storage();
  limit.refused = null;
  logged = vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the answer', () => {
  it('is ok once the report is in the queue', async () => {
    const res = await send({ reason: 'spam', details: 'bot' });
    expect(await res.json()).toEqual({ ok: true, duplicate: false });
    expect(await listReadsReviewLogs(kv)).toMatchObject([{ eventId: ID, reason: 'spam' }]);
  });

  it("is a failure when it couldn't be stored, for every reason, and a retry is stored", async () => {
    for (const reason of ['spam', 'illegal']) {
      kv.failOn(reason === 'illegal' ? 'reads_mod:illegal:' : 'reads_mod:log:');
      const res = await send({ reason });
      expect(res.status).toBe(503);
      expect((await res.json()).ok).toBe(false);
      kv.failOn('');
      expect(await (await send({ reason })).json()).toEqual({ ok: true, duplicate: false });
    }
    expect(await listReadsReviewLogs(kv)).toHaveLength(2);
  });

  it('is a failure on a live site with no storage', async () => {
    vi.stubEnv('DEV', false);
    expect((await send({ reason: 'spam' }, {})).status).toBe(503);
  });
});

describe('what the app makes of it', () => {
  const through = (res: () => Response | Promise<Response>) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => res())
    );
    return submitReadsReport({ eventId: ID, pubkey: AUTHOR, reason: 'spam' });
  };

  it('counts it only when it was stored', async () => {
    expect(await through(() => send({ reason: 'spam' }))).toEqual({ ok: true });
    kv.failOn('reads_mod:log:');
    expect(await through(() => send({ reason: 'other' }))).toEqual({ ok: false, error: 'network' });
    expect(await through(() => Response.json({ ok: false }))).toEqual({
      ok: false,
      error: 'network'
    });
  });

  it('knows the limit from a failure', async () => {
    limit.refused = { error: 'rate_limited', retryAfter: 60, scope: 'per-hour' };
    expect(await through(() => send({ reason: 'spam' }))).toEqual({
      ok: false,
      error: 'rate_limited'
    });
  });
});

describe('illegal content', () => {
  it('keeps the post, its author, the reason and the note, and nothing else', async () => {
    await send({
      reason: 'illegal',
      details: 'please look',
      content: 'the words of the post',
      naddr: 'naddr1qqqqqqqqqqqqqqqq'
    });
    const [log] = await listReadsReviewLogs(kv);
    expect(log).toEqual({
      kind: 'report',
      eventId: ID,
      pubkey: AUTHOR,
      naddr: '',
      reason: 'illegal',
      details: 'please look',
      createdAt: log.createdAt,
      ipHash: ''
    });
    expect([...kv.rows.keys()].filter((k) => k.startsWith('reads_mod:'))).toHaveLength(1);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(new RegExp(`${ID}|${AUTHOR}`));
  });

  it('has no expiry, and every other report is kept for 90 days', async () => {
    for (const reason of READS_REPORT_REASONS) await send({ reason });
    const kept = [...kv.expiry].filter(([key]) => /^reads_mod:(log|illegal):/.test(key));
    expect(kept).toHaveLength(READS_REPORT_REASONS.length);
    for (const [key, seconds] of kept) {
      const { reason } = JSON.parse(kv.rows.get(key)!);
      expect(seconds, reason).toBe(reason === 'illegal' ? undefined : 90 * 24 * 60 * 60);
    }
  });

  it('is never dropped as a repeat, of another reason or of itself', async () => {
    for (const reason of ['other', 'spam', 'illegal', 'illegal']) await send({ reason });
    const reasons = (await listReadsReviewLogs(kv)).map((log) => log.reason);
    expect(reasons.filter((r) => r === 'illegal')).toHaveLength(2);
    expect((await (await send({ reason: 'spam' })).json()).duplicate).toBe(true);
  });

  it('comes first, however many others there are, and the rest are the newest', async () => {
    await send({ reason: 'illegal' });
    for (let i = 0; i < 1200; i++) {
      const createdAt = new Date(Date.UTC(2030, 0, 1) + i * 1000).toISOString();
      kv.rows.set(`reads_mod:log:${createdAt}:x`, JSON.stringify({ kind: 'keyword', createdAt }));
    }
    const logs = await listReadsReviewLogs(kv, 2);
    expect(logs.map((l) => l.reason ?? l.createdAt)).toEqual([
      'illegal',
      '2030-01-01T00:19:59.000Z',
      '2030-01-01T00:19:58.000Z'
    ]);
  });

  it("doesn't depend on looking for repeats", async () => {
    kv.get = async () => {
      throw new Error('KV is down');
    };
    expect((await send({ reason: 'illegal' })).status).toBe(200);
  });

  it('needs a post', async () => {
    expect((await send({ reason: 'illegal', eventId: '' })).status).toBe(400);
  });
});

it("a queue that can't be read isn't shown as an empty one", async () => {
  kv.list = async () => {
    throw new Error('KV is down');
  };
  await expect(listReadsReviewLogs(kv)).rejects.toThrow();
});
