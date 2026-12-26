/** The answer to a report is what really happened to it, and illegal content stands apart. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));

const limit = vi.hoisted(() => ({ refused: null as unknown }));
vi.mock('$lib/rateCounter.server', () => ({ countRequest: vi.fn(async () => limit.refused) }));

const messages = vi.hoisted(() => ({ sent: [] as { to: string; text: string }[], fail: false }));
vi.mock('$lib/rawPublish', () => ({
  publishEventRaw: vi.fn(async (event: { tags: string[][]; pubkey: string; content: string }) => {
    if (messages.fail) throw new Error('no relay took it');
    const to = event.tags[0][1];
    messages.sent.push({ to, text: event.content });
    return 1;
  })
}));
// The words themselves, not encrypted, so a test can read them.
vi.mock('nostr-tools', async (original: () => Promise<object>) => ({
  ...(await original()),
  nip04: { encrypt: (_key: unknown, _to: string, text: string) => text }
}));

import { finalizeEvent, generateSecretKey, nip19 } from 'nostr-tools';
import { POST } from './+server';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { readReportQueue } from '$lib/reads/reportQueue.server';
import { READS_REPORT_REASONS, URGENT_REASONS } from '$lib/reads/reportReason';
import { submitReadsReport } from '$lib/reads/moderationClient';

const ID = '1'.repeat(64);
const AUTHOR = 'a'.repeat(64);

function storage() {
  const rows = new Map<string, string>();
  const expiry = new Map<string, number | undefined>();
  const labels = new Map<string, unknown>();
  let failing = '';
  return {
    rows,
    expiry,
    failOn: (prefix: string) => (failing = prefix),
    async get(key: string) {
      return rows.get(key) ?? null;
    },
    async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number; metadata?: unknown }
    ) {
      if (failing && key.startsWith(failing)) throw new Error('KV is down');
      rows.set(key, value);
      expiry.set(key, options?.expirationTtl);
      if (JSON.stringify(options?.metadata ?? '').length > 1024) throw new Error('too long');
      labels.set(key, options?.metadata);
    },
    async delete(key: string) {
      rows.delete(key);
    },
    async list({ prefix = '', limit: size = 1000, cursor = '' } = {}) {
      const all = [...rows.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      const more = from + size < all.length;
      return {
        keys: all.slice(from, from + size).map((name) => ({ name, metadata: labels.get(name) })),
        list_complete: !more,
        cursor: more ? String(from + size) : undefined
      };
    }
  };
}
let kv: ReturnType<typeof storage>;
const rowsOf = (store: typeof kv) =>
  [...store.rows].filter(([key]) => /^reads_mod:(log|illegal):/.test(key));

function send(body: Record<string, unknown>, env: Record<string, unknown> = { GATED_CONTENT: kv }) {
  const request = new Request('http://localhost/x', {
    method: 'POST',
    body: JSON.stringify({ eventId: ID, pubkey: AUTHOR, ...body })
  });
  return POST({
    request,
    platform: { env: { NOTIFICATION_PRIVATE_KEY: '7'.repeat(64), ...env } },
    getClientAddress: () => '203.0.113.9'
  } as never) as Promise<Response>;
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  kv = storage();
  limit.refused = null;
  messages.sent = [];
  messages.fail = false;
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
    expect(await res.json()).toEqual({ ok: true });
    expect((await readReportQueue(kv)).open).toMatchObject([
      { eventId: ID, pubkey: AUTHOR, reasons: { spam: 1 }, notes: [{ text: 'bot' }] }
    ]);
  });

  it("is a failure when it couldn't be stored, for every reason, and a retry is stored", async () => {
    for (const reason of ['spam', ...URGENT_REASONS]) {
      kv.failOn(reason !== 'spam' ? 'reads_mod:illegal:' : 'reads_mod:log:');
      const res = await send({ reason });
      expect(res.status).toBe(503);
      expect((await res.json()).ok).toBe(false);
      kv.failOn('');
      expect(await (await send({ reason })).json()).toEqual({ ok: true });
    }
    expect(rowsOf(kv)).toHaveLength(3);
    // Only for what was stored.
    expect(messages.sent).toHaveLength(2 * ADMIN_PUBKEYS.length);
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

for (const reason of URGENT_REASONS)
  describe(reason, () => {
    it('keeps the post, its author, the reason and the note, and nothing else', async () => {
      await send({
        reason,
        details: 'please look',
        content: 'the words of the post',
        naddr: 'naddr1qqqqqqqqqqqqqqqq'
      });
      const [[key, row]] = rowsOf(kv);
      const log = JSON.parse(row);
      expect(log).toEqual({
        kind: 'report',
        eventId: ID,
        pubkey: AUTHOR,
        naddr: '',
        reason,
        details: 'please look',
        createdAt: log.createdAt,
        ipHash: ''
      });
      expect((await kv.list({ prefix: key })).keys[0].metadata).toEqual({
        kind: 'report',
        eventId: ID,
        pubkey: AUTHOR,
        naddr: '',
        reason,
        note: true
      });
      expect([...kv.rows.keys()].filter((k) => k.startsWith('reads_mod:'))).toHaveLength(1);
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(new RegExp(`${ID}|${AUTHOR}`));
    });

    it('messages both admins each time, with the reason and the review page and no more', async () => {
      for (let i = 0; i < 2; i++) await send({ reason, details: 'my note' });
      expect(messages.sent.map((m: { to: string }) => m.to).sort()).toEqual(
        [...ADMIN_PUBKEYS, ...ADMIN_PUBKEYS].sort()
      );
      for (const { text } of messages.sent) {
        expect(text).toContain(reason === 'illegal' ? 'Illegal content' : 'Child safety');
        expect(text.match(/https?:\/\/\S+/g)).toEqual([
          'https://zap.cooking/admin/reads-moderation'
        ]);
        expect(text).not.toMatch(/[0-9a-f]{64}|n(ote|event|pub|addr)1|my note/);
      }
    });

    it("is still stored and answered when the message can't go out", async () => {
      messages.fail = true;
      expect(await (await send({ reason })).json()).toEqual({ ok: true });
      expect((await readReportQueue(kv)).open).toHaveLength(1);
    });

    it('lets the answer go before the messages when the host can finish them later', async () => {
      const later: Promise<unknown>[] = [];
      const res = await POST({
        request: new Request('http://localhost/x', {
          method: 'POST',
          body: JSON.stringify({ eventId: ID, pubkey: AUTHOR, reason })
        }),
        platform: { env: { GATED_CONTENT: kv }, ctx: { waitUntil: (p: never) => later.push(p) } },
        getClientAddress: () => '203.0.113.9'
      } as never);
      expect(res.status).toBe(200);
      expect(later).toHaveLength(1);
    });

    it("can be about a person, but an article's address alone is refused", async () => {
      expect((await send({ reason, eventId: '' })).status).toBe(200);
      expect((await readReportQueue(kv)).open).toMatchObject([{ eventId: '', pubkey: AUTHOR }]);
      expect((await send({ reason, eventId: '', naddr: 'naddr1qqqqqqqqqqqq' })).status).toBe(400);
    });
  });

it('takes every reason the apps send, and no others', async () => {
  for (const reason of ['child_safety', 'illegal', 'nsfw', 'harassment', 'spam', 'other']) {
    expect((await send({ reason })).status, reason).toBe(200);
  }
  expect((await send({ reason: 'anything' })).status).toBe(400);
});

it('nobody is messaged about the other reasons', async () => {
  for (const reason of READS_REPORT_REASONS) {
    if (!(URGENT_REASONS as readonly string[]).includes(reason)) await send({ reason });
  }
  expect(messages.sent).toEqual([]);
});

it('urgent reports have no expiry, and every other one is kept for 90 days', async () => {
  for (const reason of READS_REPORT_REASONS) await send({ reason });
  const kept = rowsOf(kv);
  expect(kept).toHaveLength(READS_REPORT_REASONS.length);
  for (const [key, row] of kept) {
    const { reason } = JSON.parse(row);
    expect(kv.expiry.get(key), reason).toBe(
      ['child_safety', 'illegal'].includes(reason) ? undefined : 90 * 24 * 60 * 60
    );
  }
});

describe('which app it came from', () => {
  it('is kept with every reason', async () => {
    for (const app of ['web', 'android', 'ios'])
      for (const reason of READS_REPORT_REASONS) {
        kv = storage();
        await send({ reason, app });
        expect(JSON.parse(rowsOf(kv)[0][1]).app, reason).toBe(app);
        expect((await readReportQueue(kv)).open[0].apps).toEqual({ [app]: 1 });
      }
  });

  it('is left out when it is missing or anything else, and the report is kept', async () => {
    for (const app of [undefined, null, '', 'windows', 'WEB', 7, ['web'], { web: 1 }]) {
      kv = storage();
      expect((await send({ reason: 'spam', app })).status).toBe(200);
      expect(JSON.parse(rowsOf(kv)[0][1])).not.toHaveProperty('app');
      expect((await readReportQueue(kv)).open).toMatchObject([{ count: 1, apps: {} }]);
    }
  });

  it('is the website for a report from the website', async () => {
    const request = vi.fn(async (..._: [string, RequestInit]) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', request);
    await submitReadsReport({ eventId: ID, pubkey: AUTHOR, reason: 'spam' });
    expect(JSON.parse(String(request.mock.calls[0][1].body)).app).toBe('web');
  });
});

describe('the address', () => {
  const secret = generateSecretKey();
  const { id, pubkey, sig, ...event } = finalizeEvent(
    { kind: 30023, created_at: 1_700_000_000, content: 'the words', tags: [['d', 'pie']] },
    secret
  );
  const address = (identifier: string) => nip19.naddrEncode({ kind: 30023, pubkey, identifier });
  const about = { eventId: id, pubkey, reason: 'spam' };

  it("is the post's own when the post came with the report, which isn't kept", async () => {
    expect((await send({ ...about, naddr: address('cake'), event })).status).toBe(200);
    expect((await readReportQueue(kv)).open).toMatchObject([
      { eventId: id, naddr: address('pie'), addressChecked: true }
    ]);
    expect(JSON.stringify(rowsOf(kv))).not.toContain('the words');
  });

  it('is marked as not checked without it, or with something that isn’t the post', async () => {
    for (const sent of [undefined, 'soup', { ...event, content: 'changed' }]) {
      kv = storage();
      expect((await send({ ...about, naddr: address('cake'), event: sent })).status).toBe(200);
      expect((await readReportQueue(kv)).open).toMatchObject([
        { eventId: id, naddr: address('cake'), addressChecked: false }
      ]);
    }
  });

  it("is left out when it's by someone else, and the report is kept", async () => {
    expect((await send({ ...about, pubkey: AUTHOR, naddr: address('pie') })).status).toBe(200);
    expect((await readReportQueue(kv)).open).toMatchObject([{ eventId: id, naddr: '' }]);
  });

  it('is never kept with an urgent report', async () => {
    for (const reason of URGENT_REASONS) await send({ ...about, reason, event });
    expect(rowsOf(kv)).toHaveLength(2);
    expect(JSON.stringify(rowsOf(kv))).not.toMatch(/naddr1|the words|addressChecked/);
  });
});

it('keeps an article with a very long address', async () => {
  const naddr = `naddr1${'q'.repeat(2000)}`;
  expect((await send({ reason: 'spam', eventId: '', naddr })).status).toBe(200);
  expect((await readReportQueue(kv)).open).toMatchObject([{ naddr, count: 1 }]);
});
