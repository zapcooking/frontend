import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../test/envMock';
import { createRateDatabase } from '../test/rateDatabase';
import {
  STATIC_NAMES,
  lookupName,
  lookupPubkey,
  resetHandleDirectoryForTests
} from './handleDirectory.server';
import { GET as nostrJson } from '../routes/.well-known/nostr.json/+server';
import { GET as nameOf } from '../routes/api/nip05/name/+server';

/** `static/.well-known/nostr.json` used to serve these. They must never change by accident. */
const LEGACY_STATIC_FILE = {
  jack: 'c5fb6ecc876e0458e3eca9918e370cbcd376901c58460512fe537a46e58c38bb',
  _: '319ad3e790634dbe86f14db9c2995b26ee3c6228be55f89c4c7fea9acc01d50a',
  seth: 'a723805cda67251191c8786f4da58f797e6977582301354ba8e91bcb0342dc9c',
  daniel: 'ee6ea13ab9fe5c4a68eaf9b1a34fe014a66b40117c50ee2a614f4cda959b6e74',
  mishroom: 'f6f30bb15f46869271c245e352921fffc1eef5776d286e3e4894e0ae905a1ad5'
};
const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const SECRET = 'test-secret';

/** Pantry as it is: one name or one account at a time, and nothing without a name. */
let members: Record<string, string>;
let down: false | 'network' | 'status';
const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  if (down === 'network') throw new Error('offline');
  if (down === 'status') return new Response('{"error":"Internal server error"}', { status: 500 });
  const url = new URL(input);
  if (url.pathname === '/.well-known/nostr.json') {
    const name = url.searchParams.get('name') ?? '';
    return Response.json({ names: members[name] ? { [name]: members[name] } : {} });
  }
  if (new Headers(init?.headers).get('Authorization') !== `Bearer ${SECRET}`)
    return new Response('', { status: 401 });
  const pubkey = url.pathname.split('/').pop();
  const username = Object.keys(members).find((name) => members[name] === pubkey);
  return username ? Response.json({ username }) : new Response('{}', { status: 404 });
});

let visitor: string;
let counts: ReturnType<typeof createRateDatabase>;

const none = { ok: true, value: null };
const ask = (query: string) =>
  nostrJson({ url: new URL(`https://zap.cooking/.well-known/nostr.json${query}`) } as never);
const askName = (pubkey: string) =>
  nameOf({
    url: new URL(`https://zap.cooking/api/nip05/name?pubkey=${pubkey}`),
    platform: { env: { SCHEDULER_DB: counts } },
    getClientAddress: () => visitor
  } as never);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  resetHandleDirectoryForTests();
  members = { alice: ALICE };
  visitor = '192.0.2.1';
  counts = createRateDatabase();
  down = false;
  env.RELAY_API_SECRET = SECRET;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('name to account', () => {
  it("finds a member's name, whatever its case", async () => {
    expect(await lookupPubkey(' Alice ')).toEqual({ ok: true, value: ALICE });
    expect(await lookupPubkey('nobody')).toEqual(none);
  });

  it('keeps the built-in names, which win without asking Pantry', async () => {
    expect(STATIC_NAMES).toEqual(LEGACY_STATIC_FILE);
    members.seth = BOB;
    expect(await lookupPubkey('seth')).toEqual({ ok: true, value: LEGACY_STATIC_FILE.seth });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never asks for something that cannot be a name', async () => {
    for (const bad of ['', 'a b', 'a/b', 'x'.repeat(31)])
      expect(await lookupPubkey(bad)).toEqual(none);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await lookupPubkey('constructor')).toEqual(none);
  });

  it('ignores an answer that is not an account', async () => {
    members.alice = 'not-a-pubkey';
    expect(await lookupPubkey('alice')).toEqual(none);
  });

  it('works for the next visitor when the first one leaves before the answer', async () => {
    // Cloudflare drops a visitor's lookup when they leave: it never finishes or fails.
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    void lookupPubkey('alice');
    expect(await lookupPubkey('alice')).toEqual({ ok: true, value: ALICE });
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    void lookupName(ALICE, SECRET);
    expect(await lookupName(ALICE, SECRET)).toEqual({ ok: true, value: 'alice' });
  });

  it('asks once for many visitors, and again after a while', async () => {
    for (let i = 0; i < 4; i++) await lookupPubkey('alice');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    await lookupPubkey('alice');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('finds a newly claimed name within about a minute', async () => {
    expect(await lookupPubkey('bob')).toEqual(none);
    members.bob = BOB;
    vi.setSystemTime(Date.now() + 60_001);
    expect(await lookupPubkey('bob')).toEqual({ ok: true, value: BOB });
  });

  for (const how of ['network', 'status'] as const) {
    it(`says it doesn't know when Pantry fails (${how}), and asks again next time`, async () => {
      down = how;
      expect(await lookupPubkey('alice')).toEqual({ ok: false });
      down = false;
      expect(await lookupPubkey('alice')).toEqual({ ok: true, value: ALICE });
    });
  }

  it('does not grow without limit', async () => {
    for (let i = 0; i < 1001; i++) await lookupPubkey(`n${i}`);
    fetchMock.mockClear();
    await lookupPubkey('n1000');
    expect(fetchMock).not.toHaveBeenCalled();
    await lookupPubkey('n0');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('account to name', () => {
  it('finds it, and says when there is none', async () => {
    expect(await lookupName(ALICE, SECRET)).toEqual({ ok: true, value: 'alice' });
    expect(await lookupName(BOB, SECRET)).toEqual(none);
  });

  it('answers for a built-in account without asking Pantry', async () => {
    expect(await lookupName(STATIC_NAMES.seth, undefined)).toEqual({ ok: true, value: 'seth' });
    expect(await lookupName(STATIC_NAMES._, SECRET)).toEqual(none);
  });

  it("doesn't give out a built-in name that Pantry has for another account", async () => {
    members = { seth: BOB };
    expect(await lookupName(BOB, SECRET)).toEqual(none);
  });

  it("doesn't take a failure, or a refused or missing secret, for no name", async () => {
    down = 'status';
    expect(await lookupName(ALICE, SECRET)).toEqual({ ok: false });
    down = false;
    expect(await lookupName(ALICE, 'wrong')).toEqual({ ok: false });
    expect(await lookupName(ALICE, undefined)).toEqual({ ok: false });
    expect(await lookupName(ALICE, SECRET)).toEqual({ ok: true, value: 'alice' });
  });
});

describe('GET /.well-known/nostr.json', () => {
  it('answers for the one name asked', async () => {
    const res = await ask('?name=Alice');
    expect(await res.json()).toEqual({ names: { alice: ALICE } });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await (await ask('?name=nobody')).json()).toEqual({ names: {} });
    expect(await (await ask('?name=_')).json()).toEqual({ names: { _: STATIC_NAMES._ } });
  });

  it('lists only the built-in names when none is asked', async () => {
    expect(await (await ask('')).json()).toEqual({ names: STATIC_NAMES });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is a 503 nobody caches when Pantry fails', async () => {
    down = 'network';
    const res = await ask('?name=alice');
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect((await ask('?name=seth')).status).toBe(200);
  });
});

describe('GET /api/nip05/name', () => {
  it("answers for one account, and keeps Pantry's other details to itself", async () => {
    expect(await (await askName(ALICE)).json()).toEqual({ name: 'alice' });
    expect(await (await askName(BOB)).json()).toEqual({ name: null });
    expect((await askName('alice')).status).toBe(400);
    // Its owner can't change this one.
    expect(await (await askName(STATIC_NAMES.seth)).json()).toEqual({
      name: 'seth',
      builtIn: true
    });
  });

  it('is a 503 nobody caches when Pantry fails', async () => {
    down = 'status';
    const res = await askName(ALICE);
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  describe('for a visitor who asks about many accounts', () => {
    const account = (i: number) => i.toString(16).padStart(64, '0');
    const askMany = async (from: number, to: number) => {
      for (let i = from; i < to; i++) expect((await askName(account(i))).status).toBe(200);
    };

    it('stops after 60 in an hour, without asking Pantry', async () => {
      await askMany(0, 60);
      fetchMock.mockClear();
      const res = await askName(ALICE);
      expect(res.status).toBe(429);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Retry-After')).toBe('3600');
      expect(await res.text()).not.toContain('alice');
      expect(fetchMock).not.toHaveBeenCalled();

      visitor = '192.0.2.2';
      expect((await askName(ALICE)).status).toBe(200);
    });

    it('stops after 60 when they ask 500 at once', async () => {
      const all = await Promise.all(Array.from({ length: 500 }, (_, i) => askName(account(i))));
      expect(all.filter((res) => res.status === 200)).toHaveLength(60);
      expect(all.filter((res) => res.status === 429)).toHaveLength(440);
      expect(fetchMock).toHaveBeenCalledTimes(60);
    });

    it('asks nobody when it cannot count', async () => {
      const broken = () => {
        throw new Error('down');
      };
      counts = { prepare: broken, batch: broken, rows: broken };
      const res = await askName(ALICE);
      expect(res.status).toBe(503);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('stops after 200 in a day', async () => {
      vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
      for (let hour = 0; hour < 4; hour++) {
        await askMany(hour * 50, (hour + 1) * 50);
        vi.setSystemTime(Date.now() + 3_600_000);
      }
      expect((await askName(ALICE)).status).toBe(429);
      vi.setSystemTime(new Date('2026-12-20T00:00:01Z'));
      expect((await askName(ALICE)).status).toBe(200);
    });

    it("doesn't count an answer it already has", async () => {
      await askName(ALICE);
      for (let i = 0; i < 70; i++) {
        expect((await askName(ALICE)).status).toBe(200);
        expect((await askName(STATIC_NAMES.seth)).status).toBe(200);
      }
      await askMany(0, 59);
      expect((await askName(account(99))).status).toBe(429);
      expect((await askName(ALICE)).status).toBe(200);
    });
  });
});
