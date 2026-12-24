/**
 * GET /api/membership — the tri-state contract (docs/pantry-contract.md).
 *
 * Before this, every per-pubkey pantry failure (network error, 5xx, 429,
 * timeout) came back as HTTP 200 `{active:false, tier:'member'}`, byte-identical
 * to a real non-member. The client cached that for the tab and the feed relay
 * cached it for 60 s, so one pantry hiccup turned paying members into
 * non-members everywhere.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ dev: false, browser: false }));

import { env } from '$env/dynamic/private';
import { GET } from './+server';
import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { LOOKUP_CONCURRENCY, UNRESOLVED_HEADER } from '$lib/membership/contract';

const A = 'a'.repeat(64); // active standard member
const B = 'b'.repeat(64); // fetch rejects (network)
const C = 'c'.repeat(64); // pantry 503
const D = 'd'.repeat(64); // pantry 429
const E = 'e'.repeat(64); // expired (pantry says is_member:false)
const F = 'f'.repeat(64); // pantry 403 (credential mismatch)
const G = '0'.repeat(63) + '1'; // GRACE period (pantry says is_member:true)
const N = '0'.repeat(63) + '3'; // 404 not a member

const future = new Date(Date.now() + 30 * 864e5).toISOString();
const past = new Date(Date.now() - 30 * 864e5).toISOString();

function member(pubkey: string, end: string, status = 'active', tier = 'standard') {
  const is_member = ['active', 'grace'].includes(status) && new Date(end) > new Date();
  return {
    pubkey,
    tier,
    status,
    is_member,
    subscription_end: end,
    subscription_start: past,
    payment_id: 'cook_stripe_1',
    payment_method: 'stripe',
    created_at: past,
    updated_at: past
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let inFlight = 0;
let maxInFlight = 0;

function makeEvent(pubkeys: string[]) {
  const url = new URL(`https://zap.cooking/api/membership?pubkeys=${pubkeys.join(',')}`);
  return {
    url,
    platform: { env: { MEMBERSHIP_ENABLED: 'true', RELAY_API_SECRET: 'test' } }
  } as any;
}

beforeEach(() => {
  env.MEMBERSHIP_ENABLED = 'true';
  env.RELAY_API_SECRET = 'test';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  inFlight = 0;
  maxInFlight = 0;
  fetchMock = vi.fn(async (input: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 2));
      const pk = String(input).split('/api/members/')[1];
      if (pk === A) return new Response(JSON.stringify(member(A, future)), { status: 200 });
      if (pk === B) throw new TypeError('fetch failed');
      if (pk === C) return new Response('upstream down', { status: 503 });
      if (pk === D) return new Response('slow down', { status: 429 });
      if (pk === E)
        return new Response(JSON.stringify(member(E, past, 'expired')), { status: 200 });
      if (pk === F) return new Response('{"error":"Invalid API key"}', { status: 403 });
      if (pk === G)
        return new Response(JSON.stringify(member(G, future, 'grace')), { status: 200 });
      return new Response('not found', { status: 404 });
    } finally {
      inFlight--;
    }
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  delete env.MEMBERSHIP_ENABLED;
  delete env.RELAY_API_SECRET;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /api/membership tri-state', () => {
  it('omits unresolvable pubkeys from the map and names them in the header', async () => {
    const res = await GET(makeEvent([A, B, C, D, F, N]));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual([A, N].sort());
    expect(body[A]).toMatchObject({ active: true, state: 'active', status: 'active' });
    expect(body[N]).toMatchObject({ active: false, state: 'inactive', tier: 'member' });
    expect(body).not.toHaveProperty('error');
    const unresolved = res.headers.get(UNRESOLVED_HEADER)!.split(',').sort();
    expect(unresolved).toEqual([B, C, D, F].sort());
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('never reports a failed lookup as a non-member (no active:false for unresolved)', async () => {
    const res = await GET(makeEvent([B, C, D, F]));
    const body = await res.json();
    expect(body).toEqual({});
    for (const pk of [B, C, D, F]) expect(body[pk]).toBeUndefined();
  });

  it('follows the pantry verdict: grace counts as active, expired does not', async () => {
    const res = await GET(makeEvent([G, E]));
    const body = await res.json();
    expect(body[G]).toMatchObject({ active: true, state: 'active', status: 'grace' });
    expect(body[E]).toMatchObject({ active: false, state: 'inactive', status: 'expired' });
    expect(res.headers.get(UNRESOLVED_HEADER)).toBeNull();
    expect(res.headers.get('cache-control')).toBe('private, max-age=60');
  });

  it('keeps every present entry a real boolean `active`', async () => {
    const res = await GET(makeEvent([A, E, N, G]));
    const body = await res.json();
    for (const v of Object.values(body) as any[]) expect(typeof v.active).toBe('boolean');
  });

  it('bounds the pantry fan-out instead of opening one request per pubkey', async () => {
    const many = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, '0'));
    await GET(makeEvent(many));
    expect(fetchMock).toHaveBeenCalledTimes(120);
    expect(maxInFlight).toBeLessThanOrEqual(LOOKUP_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});

describe('GET /api/membership and Founders', () => {
  /** What the route says about one member, with these fields changed in Pantry's answer. */
  async function ask(changes: Record<string, unknown>, end = future, status = 'active', who = A) {
    // Like Pantry today: no payment_id in this lookup.
    const record = { ...member(who, end, status), payment_id: undefined, ...changes };
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(record)));
    return (await (await GET(makeEvent([who]))).json())[who];
  }
  const inNineYears = new Date(Date.now() + 9 * 365 * 864e5).toISOString();

  for (const tier of ['standard', 'lifetime', 'cook_plus']) {
    it(`a current Founder saved as ${tier} is a Founder for life`, async () => {
      const got = await ask({ founder: 'current', tier });
      expect(got).toMatchObject({ active: true, state: 'active', tier: 'founders' });
      expect(got.expiresAt > inNineYears).toBe(true);
    });
  }

  it('a current Founder with an old end date is still a member', async () => {
    const got = await ask({ founder: 'current' }, past);
    expect(got).toMatchObject({ active: true, state: 'active', tier: 'founders' });
  });

  for (const tier of ['standard', 'lifetime', 'genesis_founder'])
    it(`a cancelled Founder saved as ${tier} is neither a Founder nor a member`, async () => {
      const got = await ask(
        { founder: 'cancelled', tier, payment_id: 'genesis_7' },
        future,
        'cancelled'
      );
      expect(got).toMatchObject({ active: false, state: 'inactive', status: 'cancelled' });
      expect(got.tier).not.toBe('founders');
      expect(got.expiresAt).toBe(future);
    });

  it('everyone else keeps their own tier', async () => {
    expect(await ask({ founder: 'none', tier: 'lifetime' })).toMatchObject({ tier: 'lifetime' });
    expect(await ask({ founder: 'none', tier: 'cook_plus' }, past, 'expired')).toMatchObject({
      active: false,
      tier: 'cook_plus',
      expiresAt: past
    });
  });

  it('without the founder field it goes by the payment id, as before', async () => {
    expect(await ask({ payment_id: 'genesis_7' }, past)).toMatchObject({
      active: true,
      tier: 'founders'
    });
    expect(await ask({ tier: 'lifetime' })).toMatchObject({ active: true, tier: 'lifetime' });
  });

  describe('one of the first Founders, on the fixed list', () => {
    const [first] = FIXED_FOUNDERS;

    for (const founder of ['none', undefined]) {
      it(`${founder ?? 'no field'} and active: a Founder`, async () => {
        const got = await ask({ founder, tier: 'lifetime' }, future, 'active', first);
        expect(got).toMatchObject({ active: true, tier: 'founders' });
      });

      it(`${founder ?? 'no field'} and ended: the list doesn't make them active`, async () => {
        const got = await ask({ founder, tier: 'lifetime' }, past, 'expired', first);
        expect(got).toMatchObject({ active: false, tier: 'lifetime', expiresAt: past });
      });
    }

    it('cancelled wins over the list, even with an active answer', async () => {
      const cancelled = { founder: 'cancelled', tier: 'lifetime' };
      expect(await ask(cancelled, future, 'cancelled', first)).toMatchObject({
        active: false,
        tier: 'lifetime'
      });
      expect((await ask(cancelled, future, 'active', first)).tier).toBe('lifetime');
    });
  });
});
