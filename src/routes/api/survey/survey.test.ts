/**
 * Unit tests for the survey:
 *   GET/POST /api/survey          (the person)
 *   GET/POST /api/admin/survey    (staff)
 *
 * NIP-98 runs for real (signed kind-27235 headers). D1 is a thin adapter
 * over node:sqlite running the checked-in migration, so the place check in
 * the INSERT and UPDATE is exercised as SQLite executes it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from 'nostr-tools';
import { normalizeUrl, sha256Hex } from '$lib/nip98';
import { MAX_ANSWER_LENGTH, SURVEY_ID, SURVEY_PLACES } from '$lib/survey/questions';
import { env } from '../../../test/envMock';

// The real admin key is not ours to hold; tests sign as a stand-in admin.
const adminKeys = vi.hoisted(() => ({ sk: new Uint8Array(32).fill(9), pubkey: '' }));
vi.mock('$lib/adminAuth', async () => {
  const { getPublicKey } = await import('nostr-tools');
  adminKeys.pubkey = getPublicKey(adminKeys.sk);
  return { ADMIN_PUBKEY: adminKeys.pubkey, ADMIN_PUBKEYS: [adminKeys.pubkey] };
});

const { GET, POST } = await import('./+server');
const admin = await import('../admin/survey/+server');

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const ENDPOINT = 'https://zap.cooking/api/survey';
const ADMIN_ENDPOINT = 'https://zap.cooking/api/admin/survey';

const sk = generateSecretKey();
const PUBKEY = getPublicKey(sk);
const otherSk = generateSecretKey();
const OTHER_PUBKEY = getPublicKey(otherSk);

const nowSec = () => Math.floor(Date.now() / 1000);

const GOOD_ANSWERS = {
  last_dinner: 'Chili. It was cold out and I had beans.',
  dinner_annoyance: 'Nothing',
  recipe_search: 'The web first; I used a blog recipe because it had photos.',
  paid_help: 'A meal kit for two months. I stopped.',
  last_used: 'past_month'
};
const goodBody = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ answers: GOOD_ANSWERS, call_ok: true, ...extra });

// ── D1 over node:sqlite ─────────────────────────────────────────────

function d1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('migrations/scheduler/0019_create_survey_responses.sql', 'utf8'));
  return {
    sqlite,
    batch: async () => [],
    prepare(query: string) {
      const stmt = sqlite.prepare(query);
      return {
        bind(...values: unknown[]) {
          return {
            first: async () => stmt.get(...values) ?? null,
            all: async () => ({ results: stmt.all(...values) }),
            run: async () => ({ meta: { changes: Number(stmt.run(...values).changes) } })
          };
        }
      };
    }
  };
}
type Db = ReturnType<typeof d1>;

/** Someone else's answer, straight into the table. */
function seed(db: Db, count: number, status = 'new') {
  const add = db.sqlite.prepare(
    `INSERT INTO survey_responses VALUES (?, ?, '{}', 0, ?, 1, 1)`
  );
  for (let i = 0; i < count; i++) {
    add.run(SURVEY_ID, getPublicKey(generateSecretKey()), status);
  }
}

const rows = (db: Db) =>
  db.sqlite.prepare('SELECT * FROM survey_responses ORDER BY created_at, pubkey').all() as any[];

// ── request builders ────────────────────────────────────────────────

async function nip98Header(opts: {
  url: string;
  method: string;
  body?: string;
  secretKey?: Uint8Array;
}): Promise<string> {
  const tags: string[][] = [
    ['u', normalizeUrl(opts.url)],
    ['method', opts.method]
  ];
  if (opts.body !== undefined) {
    tags.push(['payload', await sha256Hex(new TextEncoder().encode(opts.body))]);
  }
  const template: EventTemplate = { kind: 27235, created_at: nowSec(), tags, content: '' };
  return `Nostr ${btoa(JSON.stringify(finalizeEvent(template, opts.secretKey ?? sk)))}`;
}

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => void store.set(key, value)
  };
}

let surveyOn: string | undefined;
const platformFor = (db: Db | null, kv?: ReturnType<typeof fakeKv>) => ({
  env: {
    ...(db ? { SCHEDULER_DB: db } : {}),
    ...(kv ? { NOURISH_FLAGS: kv } : {}),
    ...(surveyOn === undefined ? {} : { SURVEY_ENABLED: surveyOn })
  }
});

async function send(
  db: Db | null,
  body: string,
  opts: { secretKey?: Uint8Array; auth?: string | null; kv?: ReturnType<typeof fakeKv> } = {}
) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const auth =
    opts.auth === undefined
      ? await nip98Header({ url: ENDPOINT, method: 'POST', body, secretKey: opts.secretKey })
      : opts.auth;
  if (auth) headers.set('Authorization', auth);
  const res = await POST({
    request: new Request(ENDPOINT, { method: 'POST', headers, body }),
    platform: platformFor(db, opts.kv),
    getClientAddress: () => '203.0.113.7'
  } as any);
  return { res, data: await res.json() };
}

async function status(db: Db | null) {
  const res = await GET({ platform: platformFor(db) } as any);
  return { res, data: await res.json() };
}

beforeEach(() => {
  surveyOn = 'true';
  delete env.SURVEY_ENABLED;
});

// ── the person ──────────────────────────────────────────────────────

describe('POST /api/survey', () => {
  it('stores the answers for the NIP-98 signer', async () => {
    const db = d1();
    const { res, data } = await send(db, goodBody());
    expect(res.status).toBe(201);
    expect(data).toEqual({ status: 'sent' });
    const [row] = rows(db);
    expect(row).toMatchObject({ survey_id: SURVEY_ID, pubkey: PUBKEY, call_ok: 1, status: 'new' });
    expect(JSON.parse(row.answers)).toEqual(GOOD_ANSWERS);
  });

  it('refuses a missing or bad signature, and stores nothing', async () => {
    const db = d1();
    const body = goodBody();
    for (const auth of [null, 'Nostr garbage', 'Bearer abc']) {
      const { res, data } = await send(db, body, { auth });
      expect(res.status).toBe(401);
      expect(data.error).toBe('auth_failed');
    }
    // A header signed for other answers can't be replayed onto these.
    const swapped = await nip98Header({ url: ENDPOINT, method: 'POST', body: '{"answers":{}}' });
    expect((await send(db, body, { auth: swapped })).res.status).toBe(401);
    // Signed for another endpoint.
    const elsewhere = await nip98Header({
      url: 'https://zap.cooking/api/account/deletion-request',
      method: 'POST',
      body
    });
    expect((await send(db, body, { auth: elsewhere })).res.status).toBe(401);
    expect(rows(db)).toEqual([]);
  });

  it('ignores a public key in the body: the signer is the person', async () => {
    const db = d1();
    const { res } = await send(db, goodBody({ pubkey: OTHER_PUBKEY }));
    expect(res.status).toBe(201);
    expect(rows(db).map((r) => r.pubkey)).toEqual([PUBKEY]);
  });

  it('says "already answered" to a second answer, and changes nothing', async () => {
    const db = d1();
    await send(db, goodBody());
    const before = rows(db);
    const again = JSON.stringify({
      answers: { ...GOOD_ANSWERS, last_dinner: 'Something else entirely' },
      call_ok: false
    });
    const { res, data } = await send(db, again);
    expect(res.status).toBe(409);
    expect(data).toEqual({ error: 'already_answered' });
    expect(rows(db)).toEqual(before);
  });

  it('gives the last place to one person and tells the next it is full', async () => {
    const db = d1();
    seed(db, SURVEY_PLACES - 1);
    const [a, b] = await Promise.all([
      send(db, goodBody()),
      send(db, goodBody(), { secretKey: otherSk })
    ]);
    expect([a.res.status, b.res.status].sort()).toEqual([201, 409]);
    expect([a.data, b.data]).toContainEqual({ error: 'full' });
    expect(rows(db)).toHaveLength(SURVEY_PLACES);
    expect((await status(db)).data).toEqual({ open: true, places_left: false });
  });

  it('counts only places that are taken: a declined answer frees its place', async () => {
    const db = d1();
    seed(db, SURVEY_PLACES);
    expect((await send(db, goodBody())).data).toEqual({ error: 'full' });

    db.sqlite
      .prepare(`UPDATE survey_responses SET status = 'declined' WHERE pubkey IN (SELECT pubkey FROM survey_responses LIMIT 1)`)
      .run();
    expect((await status(db)).data.places_left).toBe(true);
    expect((await send(db, goodBody())).res.status).toBe(201);
    expect((await send(db, goodBody(), { secretKey: otherSk })).data).toEqual({ error: 'full' });
  });

  it('a declined person cannot answer again', async () => {
    const db = d1();
    await send(db, goodBody());
    db.sqlite.prepare(`UPDATE survey_responses SET status = 'declined'`).run();
    expect((await send(db, goodBody())).data).toEqual({ error: 'already_answered' });
  });

  it('refuses everything when the survey is switched off, before reading the signature', async () => {
    for (const value of ['false', '', 'TRUE', undefined]) {
      surveyOn = value;
      const db = d1();
      const { res, data } = await send(db, goodBody(), { auth: null });
      expect(res.status).toBe(403);
      expect(data).toEqual({ error: 'closed' });
      expect((await send(db, goodBody())).res.status).toBe(403);
      expect(rows(db)).toEqual([]);
      expect((await status(db)).data).toEqual({ open: false, places_left: false });
    }
  });

  it('refuses unknown questions, unknown choices, too-long and missing answers', async () => {
    const db = d1();
    const cases: [unknown, string][] = [
      [{ answers: { ...GOOD_ANSWERS, favourite_colour: 'blue' } }, 'unknown_question'],
      [{ answers: { ...GOOD_ANSWERS, last_used: 'yesterday' } }, 'bad_choice'],
      [{ answers: { ...GOOD_ANSWERS, paid_help: 'x'.repeat(MAX_ANSWER_LENGTH + 1) } }, 'too_long'],
      [{ answers: { ...GOOD_ANSWERS, dinner_annoyance: '   ' } }, 'missing_answer'],
      [{ answers: { ...GOOD_ANSWERS, recipe_search: 'x'.repeat(MAX_ANSWER_LENGTH + 1) } }, 'too_long'],
      [{ answers: { last_dinner: 'only one' } }, 'missing_answer'],
      [{ answers: { ...GOOD_ANSWERS, last_used: 'this_week' } }, 'bad_choice'],
      [{ answers: { ...GOOD_ANSWERS, paid_help: 42 } }, 'bad_request'],
      [{ answers: GOOD_ANSWERS, call_ok: 'yes' }, 'bad_request'],
      [{ answers: [] }, 'bad_request'],
      [[], 'bad_request'],
      [null, 'bad_request']
    ];
    for (const [body, error] of cases) {
      const { res, data } = await send(db, JSON.stringify(body));
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(data.error).toBe(error);
    }
    expect((await send(db, 'not json')).res.status).toBe(400);
    expect(rows(db)).toEqual([]);
  });

  it('takes the optional question left empty or left out, and stores it as empty', async () => {
    const { recipe_search: _skipped, ...withoutSearch } = GOOD_ANSWERS;
    for (const answers of [withoutSearch, { ...GOOD_ANSWERS, recipe_search: '  ' }]) {
      const db = d1();
      const { res } = await send(db, JSON.stringify({ answers }));
      expect(res.status).toBe(201);
      expect(JSON.parse(rows(db)[0].answers)).toEqual({ ...GOOD_ANSWERS, recipe_search: '' });
    }
  });

  it('takes an answer of exactly the longest length, trimmed', async () => {
    const db = d1();
    const long = 'y'.repeat(MAX_ANSWER_LENGTH);
    const body = JSON.stringify({ answers: { ...GOOD_ANSWERS, paid_help: `  ${long}\n` } });
    expect((await send(db, body)).res.status).toBe(201);
    expect(JSON.parse(rows(db)[0].answers).paid_help).toBe(long);
    expect(rows(db)[0].call_ok).toBe(0);
  });

  it('fits four 1,000-character answers within the size limit', async () => {
    const { MAX_BODY_BYTES } = await import('$lib/survey/validate');
    // 食 is 3 bytes in UTF-8; " is escaped to 2 bytes by JSON. Both well past plain text.
    for (const ch of ['食', '"']) {
      const db = d1();
      const full = ch.repeat(MAX_ANSWER_LENGTH);
      const answers = {
        last_dinner: full,
        dinner_annoyance: full,
        recipe_search: full,
        paid_help: full,
        last_used: 'never'
      };
      const body = JSON.stringify({ answers, call_ok: true });
      expect(new TextEncoder().encode(body).byteLength).toBeLessThan(MAX_BODY_BYTES);
      const { res } = await send(db, body);
      expect(res.status).toBe(201);
      expect(JSON.parse(rows(db)[0].answers)).toEqual(answers);
    }
  });

  it('refuses a body over the size limit', async () => {
    const db = d1();
    const body = JSON.stringify({ answers: GOOD_ANSWERS, padding: 'z'.repeat(17 * 1024) });
    const { res, data } = await send(db, body);
    expect(res.status).toBe(413);
    expect(data.error).toBe('too_large');
    expect(rows(db)).toEqual([]);
  });

  it('limits attempts per IP address, signed or not', async () => {
    const db = d1();
    const kv = fakeKv();
    for (let i = 0; i < 10; i++) await send(db, goodBody(), { kv, auth: null });
    const { res, data } = await send(db, goodBody(), { kv });
    expect(res.status).toBe(429);
    expect(data.error).toBe('rate_limited');
    expect(rows(db)).toEqual([]);
    // The address is stored hashed, never as typed.
    expect([...kv.store.keys()].join(' ')).not.toContain('203.0.113.7');
  });

  it('never logs answers or public keys', async () => {
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    try {
      const db = d1();
      await send(db, goodBody());
      await send(db, goodBody());
      await send(db, goodBody(), { auth: 'Nostr garbage' });
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      expect(logged).not.toContain(PUBKEY);
      expect(logged).not.toContain('Chili');
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('500s without a database', async () => {
    expect((await send(null, goodBody())).res.status).toBe(500);
  });
});

describe('GET /api/survey', () => {
  it('says only whether it is open and whether places are left', async () => {
    const db = d1();
    await send(db, goodBody());
    const { res, data } = await status(db);
    expect(res.status).toBe(200);
    expect(data).toEqual({ open: true, places_left: true });
  });
});

// ── staff ───────────────────────────────────────────────────────────

describe('/api/admin/survey', () => {
  async function adminCall(db: Db, method: 'GET' | 'POST', body?: string, secretKey = adminKeys.sk) {
    const headers = new Headers({
      Authorization: await nip98Header({ url: ADMIN_ENDPOINT, method, body, secretKey })
    });
    const handler = method === 'GET' ? admin.GET : admin.POST;
    const res = await handler({
      request: new Request(ADMIN_ENDPOINT, { method, headers, body }),
      url: new URL(ADMIN_ENDPOINT),
      platform: platformFor(db)
    } as any);
    return { res, data: await res.json() };
  }

  it('refuses anyone but an admin, for reads and changes', async () => {
    const db = d1();
    await send(db, goodBody());
    const get = await adminCall(db, 'GET', undefined, sk);
    expect(get.res.status).toBe(403);
    expect(JSON.stringify(get.data)).not.toContain('Chili');

    const post = await adminCall(db, 'POST', JSON.stringify({ pubkey: PUBKEY, status: 'paid' }), sk);
    expect(post.res.status).toBe(403);
    expect(rows(db)[0].status).toBe('new');

    // Unsigned.
    const res = await admin.GET({
      request: new Request(ADMIN_ENDPOINT),
      url: new URL(ADMIN_ENDPOINT),
      platform: platformFor(db)
    } as any);
    expect(res.status).toBe(403);
  });

  it('lists answers, marks one paid and undoes it', async () => {
    const db = d1();
    await send(db, goodBody());
    const listed = await adminCall(db, 'GET');
    expect(listed.res.status).toBe(200);
    expect(listed.data).toMatchObject({ survey_id: SURVEY_ID, places: SURVEY_PLACES });
    expect(listed.data.responses).toHaveLength(1);
    expect(listed.data.responses[0]).toMatchObject({
      pubkey: PUBKEY,
      answers: GOOD_ANSWERS,
      call_ok: true,
      status: 'new'
    });

    const body = (status: string) => JSON.stringify({ pubkey: PUBKEY, status });
    expect((await adminCall(db, 'POST', body('paid'))).res.status).toBe(200);
    expect(rows(db)[0].status).toBe('paid');
    expect((await adminCall(db, 'POST', body('new'))).res.status).toBe(200);
    expect(rows(db)[0].status).toBe('new');
  });

  it('declining frees a place; undoing it is refused once the place is gone', async () => {
    const db = d1();
    await send(db, goodBody());
    seed(db, SURVEY_PLACES - 1);
    const body = (status: string) => JSON.stringify({ pubkey: PUBKEY, status });

    expect((await adminCall(db, 'POST', body('declined'))).res.status).toBe(200);
    expect((await send(db, goodBody(), { secretKey: otherSk })).res.status).toBe(201);

    const undo = await adminCall(db, 'POST', body('new'));
    expect(undo.res.status).toBe(409);
    expect(undo.data.error).toBe('full');
    expect(rows(db).find((r) => r.pubkey === PUBKEY).status).toBe('declined');
  });

  it('rejects unknown statuses and pubkeys', async () => {
    const db = d1();
    await send(db, goodBody());
    for (const body of [
      { pubkey: PUBKEY, status: 'refunded' },
      { pubkey: 'npub1abc', status: 'paid' },
      {}
    ]) {
      expect((await adminCall(db, 'POST', JSON.stringify(body))).res.status).toBe(400);
    }
    expect((await adminCall(db, 'POST', 'null')).res.status).toBe(400);
    const missing = await adminCall(db, 'POST', JSON.stringify({ pubkey: OTHER_PUBKEY, status: 'paid' }));
    expect(missing.res.status).toBe(404);
  });
});
