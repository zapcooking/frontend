/**
 * Buying a Founders seat must give access that lasts, once, under one number.
 *
 * Both payment routes run here against a stand-in for Pantry that behaves like
 * the real one (member-relay `api/index.ts`): it ignores `subscription_end`,
 * adds `subscription_months` to whatever the member already has, lists 100
 * members at a time (newest first), and applies a renewal once per
 * `payment_id`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getReceiveRequestReceives: vi.fn(),
  getInvoiceMetadata: vi.fn(),
  getInvoiceMetadataByPaymentHash: vi.fn(),
  retrieve: vi.fn(),
  create: vi.fn()
}));

vi.mock('$lib/strikeService.server', () => ({
  getReceiveRequestReceives: mocks.getReceiveRequestReceives
}));
vi.mock('$lib/invoiceMetadataStore.server', () => ({
  getInvoiceMetadata: mocks.getInvoiceMetadata,
  getInvoiceMetadataByPaymentHash: mocks.getInvoiceMetadataByPaymentHash
}));
vi.mock('stripe', () => {
  class StripeStub {
    checkout = { sessions: { retrieve: mocks.retrieve, create: mocks.create } };
  }
  return { default: StripeStub };
});

import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { load as foundersPage } from '../../founders/+page.server';
import { load as membershipPage } from '../../membership/+page.server';
import { POST as payByCard } from './complete-payment/+server';
import { POST as payByLightning } from './verify-lightning-payment/+server';
import { POST as createCardSession } from '../stripe/create-genesis-session/+server';

const BUYER = 'ab'.repeat(32);
const NOW = new Date('2026-12-20T12:00:00Z');
const DAY = 86_400_000;

type Row = {
  pubkey: string;
  status: string;
  tier: string;
  subscription_end: string;
  payment_id: string | null;
  payment_method: string | null;
  created_at: string;
};

class FakePantry {
  rows: Row[] = [];
  /** Answer the next call to this route with a 500. */
  failNext: 'add' | 'renew' | null = null;
  /** Answer renewals with "already applied" and change nothing. */
  ignoreRenewals = false;
  /** Hold every list answer until this many have been asked for. */
  listTogether = 0;
  waiting: (() => void)[] = [];

  add(row: Partial<Row> & { pubkey: string }) {
    this.rows.push({
      status: 'active',
      tier: 'standard',
      subscription_end: new Date(Date.now() + 365 * DAY).toISOString(),
      payment_id: null,
      payment_method: 'stripe',
      created_at: new Date(Date.now() - this.rows.length * 1000).toISOString(),
      ...row
    });
  }

  find(pubkey: string) {
    return this.rows.find((r) => r.pubkey === pubkey);
  }

  private extended(from: string | null, months: number) {
    const start = from && new Date(from) > new Date() ? new Date(from) : new Date();
    start.setMonth(start.getMonth() + months);
    return start.toISOString();
  }

  fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

    if (url.pathname === '/api/members' && !init.method) {
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const newestFirst = [...this.rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
      const answer = {
        members: newestFirst.slice(offset, offset + limit),
        total: newestFirst.length
      };
      const copy = JSON.stringify(answer);
      if (this.listTogether > 0) {
        await new Promise<void>((resolve) => {
          this.waiting.push(resolve);
          if (this.waiting.length >= this.listTogether) {
            this.listTogether = 0;
            this.waiting.forEach((go) => go());
          }
        });
      }
      return new Response(copy, { status: 200 });
    }

    if (url.pathname === '/api/members' && init.method === 'POST') {
      if (this.failNext === 'add') {
        this.failNext = null;
        return reply({ error: 'Internal server error' }, 500);
      }
      const months = body.subscription_months ?? 12;
      const row = this.find(body.pubkey);
      if (row) {
        row.status = 'active';
        row.tier = body.tier;
        row.subscription_end = this.extended(row.subscription_end, months);
        row.payment_id = body.payment_id ?? row.payment_id;
        row.payment_method = body.payment_method ?? row.payment_method;
        return reply({ success: true, action: 'extended', member: row });
      }
      // Pantry looks, then inserts. The second of two inserts breaks the unique key.
      await Promise.resolve();
      if (this.find(body.pubkey)) return reply({ error: 'Internal server error' }, 500);
      this.add({
        pubkey: body.pubkey,
        tier: body.tier,
        subscription_end: this.extended(null, months),
        payment_id: body.payment_id ?? null,
        payment_method: body.payment_method,
        created_at: new Date().toISOString()
      });
      return reply({ success: true, action: 'created', member: this.find(body.pubkey) }, 201);
    }

    const renew = url.pathname.match(/^\/api\/members\/([^/]+)\/renew$/);
    if (renew && init.method === 'POST') {
      if (this.failNext === 'renew') {
        this.failNext = null;
        return reply({ error: 'Internal server error' }, 500);
      }
      if (!body.subscription_months || body.subscription_months < 1) {
        return reply({ error: 'subscription_months must be at least 1' }, 400);
      }
      const row = this.find(renew[1]);
      if (!row) return reply({ error: 'Member not found' }, 404);
      if (this.ignoreRenewals || (body.payment_id && row.payment_id === body.payment_id)) {
        return reply({ success: true, action: 'already_applied', member: row });
      }
      row.status = 'active';
      row.subscription_end = this.extended(row.subscription_end, body.subscription_months);
      row.payment_id = body.payment_id ?? row.payment_id;
      return reply({ success: true, action: 'renewed', member: row });
    }

    throw new Error(`Unexpected call: ${init.method ?? 'GET'} ${input}`);
  };
}

let pantry: FakePantry;

function event(body: unknown, extraEnv: Record<string, string> = {}) {
  return {
    request: new Request('https://zap.cooking/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
    platform: {
      env: {
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 's',
        STRIPE_SECRET_KEY: 'sk_test',
        ...extraEnv
      }
    }
  } as never;
}

function paidSession(metadata: Record<string, string>) {
  mocks.retrieve.mockResolvedValue({ payment_status: 'paid', metadata });
}

const ROUTES = [
  {
    name: 'card',
    buy: (pubkey = BUYER) => {
      paidSession({ tier: 'genesis_founder', type: 'lifetime', pubkey });
      return payByCard(event({ sessionId: 'cs_1', pubkey }));
    }
  },
  {
    name: 'Lightning',
    buy: (pubkey = BUYER) => {
      mocks.getInvoiceMetadata.mockResolvedValue({
        pubkey,
        tier: 'pro',
        period: 'annual',
        product: 'genesis',
        receiveRequestId: 'rr_1',
        createdAt: Date.now()
      });
      return payByLightning(event({ receiveRequestId: 'rr_1', pubkey }));
    }
  }
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  pantry = new FakePantry();
  vi.stubGlobal('fetch', pantry.fetch);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.getReceiveRequestReceives.mockReset().mockResolvedValue([{ state: 'COMPLETED' }]);
  mocks.getInvoiceMetadata.mockReset();
  mocks.retrieve.mockReset();
  mocks.create.mockReset().mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/cs_1' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const endYear = (pubkey = BUYER) =>
  new Date(pantry.find(pubkey)?.subscription_end ?? 0).getUTCFullYear();

for (const { name, buy } of ROUTES) {
  describe(`a Founders seat paid by ${name}`, () => {
    it('gives a new buyer access through 2099', async () => {
      const res = await buy();
      expect(res.status).toBe(200);
      expect((await res.json()).founderNumber).toBe(7);
      expect(endYear()).toBe(2099);
      expect(pantry.find(BUYER)?.payment_id).toBe('genesis_7');
      expect(pantry.find(BUYER)?.payment_method).toBe(
        name === 'card' ? 'stripe' : 'lightning_strike'
      );
    });

    it('gives a buyer with active Cook+ access through 2099', async () => {
      pantry.add({ pubkey: BUYER, payment_id: 'cook_stripe_1' });
      expect((await buy()).status).toBe(200);
      expect(endYear()).toBe(2099);
      expect(pantry.find(BUYER)?.payment_id).toBe('genesis_7');
    });

    it('gives a buyer whose Cook+ ended access through 2099', async () => {
      pantry.add({
        pubkey: BUYER,
        status: 'expired',
        subscription_end: '2026-01-31T00:00:00Z',
        payment_id: 'cook_stripe_1'
      });
      expect((await buy()).status).toBe(200);
      expect(endYear()).toBe(2099);
      expect(pantry.find(BUYER)?.status).toBe('active');
    });

    it('changes nothing when the confirmation page is reloaded', async () => {
      await buy();
      const before = { ...pantry.find(BUYER) };
      const again = await buy();
      expect((await again.json()).founderNumber).toBe(7);
      expect(pantry.find(BUYER)).toEqual(before);
    });

    for (const isMember of [false, true]) {
      it(`adds one term when two checks of one payment run together (${isMember ? 'Cook+' : 'new'} buyer)`, async () => {
        if (isMember) pantry.add({ pubkey: BUYER, payment_id: 'cook_stripe_1' });
        pantry.listTogether = 2;
        // Started one after the other: two imports of a mocked module at the same
        // moment can load the real Stripe library. They still overlap at Pantry.
        const first = buy();
        await vi.waitFor(() => expect(pantry.waiting).toHaveLength(1));
        const answers = await Promise.all([first, buy()]);
        for (const res of answers) expect((await res.json()).founderNumber).toBe(7);
        expect(pantry.rows).toHaveLength(1);
        expect(endYear()).toBe(2099);
      });
    }

    // 6 is the highest active seat, so a cancelled 7 gets 7 again: the payment ID
    // Pantry already holds. A cancelled 3 gets 7, like anyone else.
    for (const [old, end] of [
      ['genesis_7', '2026-06-01T00:00:00Z'],
      ['genesis_7', '2027-06-01T00:00:00Z'],
      ['genesis_07', '2026-06-01T00:00:00Z'],
      ['genesis_3', '2026-06-01T00:00:00Z']
    ]) {
      describe(`by a cancelled Founder (${old}, access to ${end.slice(0, 4)})`, () => {
        beforeEach(() => {
          pantry.add({ pubkey: 'cd'.repeat(32), payment_id: 'genesis_6' });
          pantry.add({
            pubkey: BUYER,
            status: 'cancelled',
            payment_id: old,
            subscription_end: end
          });
        });

        const expectLastingSeat = () => {
          expect(pantry.find(BUYER)?.status).toBe('active');
          expect(endYear()).toBe(2099);
          expect(pantry.rows).toHaveLength(2);
        };

        it('gives a seat that lasts, and a reload changes nothing', async () => {
          expect((await (await buy()).json()).founderNumber).toBe(7);
          expectLastingSeat();
          const before = { ...pantry.find(BUYER) };
          expect((await (await buy()).json()).founderNumber).toBe(7);
          expect(pantry.find(BUYER)).toEqual(before);
        });

        it('can be finished by trying again after the renewal fails', async () => {
          pantry.failNext = 'renew';
          expect((await buy()).status).toBe(500);
          expect((await (await buy()).json()).founderNumber).toBe(7);
          expectLastingSeat();
        });

        it('adds one term when two checks run together', async () => {
          pantry.listTogether = 2;
          const first = buy();
          await vi.waitFor(() => expect(pantry.waiting).toHaveLength(1));
          for (const res of await Promise.all([first, buy()])) {
            expect((await res.json()).founderNumber).toBe(7);
          }
          expectLastingSeat();
        });
      });
    }

    it('does not report success when Pantry added no time', async () => {
      pantry.ignoreRenewals = true;
      expect((await buy()).status).toBe(500);
    });

    it('changes nothing when the confirmation page is reloaded', async () => {
      await buy();
      const before = { ...pantry.find(BUYER) };
      const again = await buy();
      expect((await again.json()).founderNumber).toBe(7);
      expect(pantry.find(BUYER)).toEqual(before);
    });

    for (const isMember of [false, true]) {
      it(`adds one term when two checks of one payment run together (${isMember ? 'Cook+' : 'new'} buyer)`, async () => {
        if (isMember) pantry.add({ pubkey: BUYER, payment_id: 'cook_stripe_1' });
        pantry.listTogether = 2;
        // Started one after the other: two imports of a mocked module at the same
        // moment can load the real Stripe library. They still overlap at Pantry.
        const first = buy();
        await vi.waitFor(() => expect(pantry.waiting).toHaveLength(1));
        const answers = await Promise.all([first, buy()]);
        for (const res of answers) expect((await res.json()).founderNumber).toBe(7);
        expect(pantry.rows).toHaveLength(1);
        expect(endYear()).toBe(2099);
      });
    }

    it('gives a cancelled Founder who buys again a seat that lasts', async () => {
      pantry.add({ pubkey: BUYER, status: 'cancelled', payment_id: 'genesis_7' });
      expect((await buy()).status).toBe(200);
      expect(pantry.find(BUYER)?.status).toBe('active');
      expect(endYear()).toBe(2099);
    });

    it('knows an existing Founder who is not among the newest 100 members', async () => {
      pantry.add({ pubkey: BUYER, payment_id: 'genesis_7', created_at: '2025-01-01T00:00:00Z' });
      for (let i = 0; i < 150; i++) pantry.add({ pubkey: i.toString(16).padStart(64, '0') });
      const before = { ...pantry.find(BUYER) };
      expect((await (await buy()).json()).founderNumber).toBe(7);
      expect(pantry.find(BUYER)).toEqual(before);
    });

    it('numbers after every Founder, not only the newest 100 members', async () => {
      pantry.add({
        pubkey: 'cd'.repeat(32),
        payment_id: 'genesis_8',
        created_at: '2025-01-01T00:00:00Z'
      });
      for (let i = 0; i < 1200; i++) pantry.add({ pubkey: i.toString(16).padStart(64, '0') });
      expect((await (await buy()).json()).founderNumber).toBe(9);
    });

    for (const step of ['add', 'renew'] as const) {
      it(`can be finished by trying again after Pantry fails at "${step}"`, async () => {
        pantry.failNext = step;
        expect((await buy()).status).toBe(500);
        expect((await buy()).status).toBe(200);
        expect(endYear()).toBe(2099);
        expect(pantry.find(BUYER)?.payment_id).toBe('genesis_7');
      });
    }

    for (const [saved, next] of [
      [[], 7],
      [[4], 7],
      [[6], 7],
      [[7], 8],
      [[2, 4, 20], 21]
    ] as [number[], number][]) {
      it(`gives #${next} when the saved numbers are [${saved}]`, async () => {
        saved.forEach((n) => {
          pantry.add({ pubkey: n.toString(16).padStart(64, '0'), payment_id: `genesis_${n}` });
        });
        expect((await (await buy()).json()).founderNumber).toBe(next);
        expect(pantry.find(BUYER)?.payment_id).toBe(`genesis_${next}`);
        expect(endYear()).toBe(2099);
      });
    }

    it('keeps the number of one of the first Founders, whatever is saved', async () => {
      const [first, , , , , sixth] = FIXED_FOUNDERS;
      pantry.add({ pubkey: 'cd'.repeat(32), payment_id: 'genesis_21' });
      pantry.add({ pubkey: first, payment_id: 'cook_stripe_1' });
      pantry.add({ pubkey: sixth, payment_id: 'genesis_4' });
      expect((await (await buy(first)).json()).founderNumber).toBe(1);
      expect(endYear(first)).toBe(2099);
      expect((await (await buy(sixth)).json()).founderNumber).toBe(6);
      expect(pantry.find(sixth)?.payment_id).toBe('genesis_4');
    });

    it('refuses a 22nd seat and writes nothing', async () => {
      pantry.add({ pubkey: 'cd'.repeat(32), payment_id: 'genesis_21' });
      expect((await buy()).status).toBe(400);
      expect(pantry.find(BUYER)).toBeUndefined();
    });

    it('stores an uppercase key as the same member', async () => {
      pantry.add({ pubkey: BUYER, payment_id: 'cook_stripe_1' });
      expect((await buy(BUYER.toUpperCase())).status).toBe(200);
      expect(pantry.rows).toHaveLength(1);
      expect(endYear()).toBe(2099);
    });
  });
}

describe('card checkout and its confirmation agree', () => {
  it('accepts the payment our own checkout made', async () => {
    const made = await createCardSession(
      event({ successUrl: 'https://a.test', cancelUrl: 'https://a.test', pubkey: BUYER })
    );
    expect(made.status).toBe(200);
    paidSession(mocks.create.mock.calls[0][0].metadata);
    expect((await payByCard(event({ sessionId: 'cs_1', pubkey: BUYER }))).status).toBe(200);
  });

  for (const setting of [undefined, 'genesis-founder', 'genesis_founder']) {
    it(`finishes, once, a payment refused before the fix (GENESIS_TIER: ${setting})`, async () => {
      // What checkout wrote before the fix. Opened again months later.
      paidSession({ tier: 'genesis_founder', type: 'lifetime', pubkey: BUYER });
      const reopen = () =>
        payByCard(
          event({ sessionId: 'cs_old', pubkey: BUYER }, setting ? { GENESIS_TIER: setting } : {})
        );
      expect((await (await reopen()).json()).founderNumber).toBe(7);
      const before = { ...pantry.find(BUYER) };
      expect((await (await reopen()).json()).founderNumber).toBe(7);
      expect(pantry.find(BUYER)).toEqual(before);
      expect(pantry.rows).toHaveLength(1);
      expect(endYear()).toBe(2099);
    });
  }

  it('refuses a payment that was refunded', async () => {
    mocks.retrieve.mockResolvedValue({
      payment_status: 'paid',
      metadata: { tier: 'genesis_founder', pubkey: BUYER },
      payment_intent: { latest_charge: { refunded: true } }
    });
    expect((await payByCard(event({ sessionId: 'cs_1', pubkey: BUYER }))).status).toBe(400);
    expect(pantry.rows).toHaveLength(0);
  });

  it('will not start a checkout that names no account', async () => {
    const made = await createCardSession(
      event({ successUrl: 'https://a.test', cancelUrl: 'https://a.test' })
    );
    expect(made.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  for (const [what, metadata] of [
    ['names no account', { tier: 'genesis_founder' }],
    ['names another account', { tier: 'genesis_founder', pubkey: 'cd'.repeat(32) }],
    ['was for Cook+', { tier: 'cook', pubkey: BUYER }]
  ] as [string, Record<string, string>][]) {
    it(`refuses a payment that ${what}`, async () => {
      paidSession(metadata);
      const res = await payByCard(event({ sessionId: 'cs_1', pubkey: BUYER }));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(pantry.rows).toHaveLength(0);
    });
  }
});

describe('both Founders pages', () => {
  for (const [name, load] of [
    ['founders', foundersPage],
    ['membership', membershipPage]
  ] as const) {
    it(`${name}: no number is shown twice after the next sale`, async () => {
      // #1 and #5 have no Founder record, and #6 is saved under a lower number.
      [2, 3, 4].forEach((n) =>
        pantry.add({ pubkey: FIXED_FOUNDERS[n - 1], payment_id: `genesis_${n}` })
      );
      pantry.add({ pubkey: FIXED_FOUNDERS[5], payment_id: 'genesis_1' });
      await ROUTES[0].buy();
      const page = (await load({
        fetch: pantry.fetch,
        platform: { env: { RELAY_API_SECRET: 's' } },
        setHeaders: () => {}
      } as never)) as { founders: { number: number; pubkey: string }[] };
      const numbers = page.founders.map((f) => f.number);
      expect(new Set(numbers).size).toBe(numbers.length);
      const shown = (pubkey: string) => page.founders.find((f) => f.pubkey === pubkey)?.number;
      expect(shown(BUYER)).toBe(7);
      [2, 3, 4, 6].forEach((n) => expect(shown(FIXED_FOUNDERS[n - 1])).toBe(n));
    });
  }

  it('the fixed list is six different accounts', () => {
    expect(new Set(FIXED_FOUNDERS).size).toBe(6);
    FIXED_FOUNDERS.forEach((pubkey) => expect(pubkey).toMatch(/^[0-9a-f]{64}$/));
  });
});
