/** A payment starts a sponsor or boost once, on the real stores and routes with a made-up KV. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const strike = vi.hoisted(() => ({ receives: vi.fn() }));
vi.mock('$lib/strikeService.server', () => ({ getReceiveRequestReceives: strike.receives }));
vi.mock('$lib/strikeWebhookAuth.server', () => ({ refuseUnlessFromStrike: async () => null }));

import * as boosts from '$lib/boostStore.server';
import * as sponsors from '$lib/sponsorStore.server';
import { POST as boostPage } from './boost/verify-payment/+server';
import { POST as boostWebhook } from './boost/strike-webhook/+server';
import { POST as sponsorPage } from './sponsor/verify-payment/+server';
import { POST as sponsorWebhook } from './sponsor/strike-webhook/+server';

const DAY = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;

class FakeKV {
  data = new Map<string, string>();
  failNext: string | null = null;
  puts: string[] = [];
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string) {
    if (this.failNext === key) {
      this.failNext = null;
      throw new Error('made-up failed save');
    }
    this.puts.push(key);
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}
let kv: FakeKV;

const common = {
  id: 'p1',
  buyerPubkey: 'b'.repeat(64),
  durationKey: '24h',
  amountSats: 1,
  receiveRequestId: 'rr1',
  paymentHash: 'h',
  status: 'pending',
  createdAt: START,
  activatedAt: null,
  expiresAt: null
};
const kinds = {
  sponsor: {
    list: 'sponsor-active-list',
    store: () => sponsors.storeSponsor(kv, { ...common, tier: 'headline', title: 't' } as never),
    record: () => sponsors.getSponsor(kv, 'p1'),
    shown: async () => (await sponsors.getActiveSponsors(kv)).map((s) => s.id),
    page: sponsorPage,
    webhook: sponsorWebhook,
    body: { sponsorId: 'p1', receiveRequestId: 'rr1' }
  },
  boost: {
    list: 'boost-active-list',
    store: () => boosts.storeBoost(kv, { ...common, tier: 'featured', recipeTitle: 'r' } as never),
    record: () => boosts.getBoost(kv, 'p1'),
    shown: async () => (await boosts.getActiveBoosts(kv)).map((b) => b.id),
    page: boostPage,
    webhook: boostWebhook,
    body: { boostId: 'p1', receiveRequestId: 'rr1' }
  }
};

beforeEach(async () => {
  kv = new FakeKV();
  vi.useFakeTimers({ now: START });
  strike.receives.mockReset().mockResolvedValue([{ state: 'COMPLETED' }]);
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

for (const [name, kind] of Object.entries(kinds)) {
  const post = async (handler: unknown, body: unknown): Promise<Response> =>
    (handler as (event: unknown) => Promise<Response>)({
      request: new Request('https://zap.cooking/x', { method: 'POST', body: JSON.stringify(body) }),
      platform: { env: { GATED_CONTENT: kv } }
    });
  const message = {
    eventType: 'receive-request.receive-completed',
    data: { entityId: 'rr1' }
  };
  const ways = {
    'the buyer’s page': () => post(kind.page, kind.body),
    'the webhook': () => post(kind.webhook, message)
  };

  for (const [way, pay] of Object.entries(ways)) {
    describe(`${name}, through ${way}`, () => {
      beforeEach(() => kind.store());

      it('starts once, and a repeat while it runs changes nothing', async () => {
        expect((await pay()).status).toBe(200);
        expect(await kind.record()).toMatchObject({ status: 'active', expiresAt: START + DAY });
        expect(await kind.shown()).toEqual(['p1']);

        kv.puts = [];
        vi.setSystemTime(START + DAY / 2);
        expect((await pay()).status).toBe(200);
        expect(kv.puts).toEqual([]);
        expect(await kind.record()).toMatchObject({ activatedAt: START, expiresAt: START + DAY });
      });

      it('stays ended after its time, whether or not it was cleaned up yet', async () => {
        await pay();
        vi.setSystemTime(START + DAY);
        kv.data.delete(kind.list); // ended and off the list, but the record still says active
        kv.puts = [];
        expect((await pay()).status).toBe(200);
        expect(kv.puts).toEqual([]);

        kv.data.set(kind.list, '["p1"]');
        expect(await kind.shown()).toEqual([]);
        kv.puts = [];
        expect((await pay()).status).toBe(200);
        expect(kv.puts).toEqual([]);
        expect(await kind.record()).toMatchObject({ status: 'expired', expiresAt: START + DAY });
        expect(await kind.shown()).toEqual([]);
      });

      it('answers with an error when a save fails, and a repeat finishes it', async () => {
        kv.failNext = `${name}:p1`;
        expect((await pay()).status).toBe(500);
        expect(await kind.record()).toMatchObject({ status: 'pending' });

        kv.failNext = kind.list;
        expect((await pay()).status).toBe(500);
        expect(await kind.shown()).toEqual([]);

        vi.setSystemTime(START + 60_000);
        kv.failNext = kind.list;
        expect((await pay()).status).toBe(500);
        expect((await pay()).status).toBe(200);
        expect(await kind.shown()).toEqual(['p1']);
        expect(await kind.record()).toMatchObject({ activatedAt: START, expiresAt: START + DAY });
      });

      it('is put back when it is missing from the list, beside the others', async () => {
        await pay();
        kv.data.set(kind.list, '["other"]');
        expect((await pay()).status).toBe(200);
        expect(JSON.parse(kv.data.get(kind.list)!)).toEqual(['other', 'p1']);
        expect(await kind.record()).toMatchObject({ expiresAt: START + DAY });
      });

      it('does not start before the payment is completed', async () => {
        strike.receives.mockResolvedValue([{ state: 'PENDING' }]);
        await pay();
        expect(await kind.record()).toMatchObject({ status: 'pending' });
        expect(kv.data.has(kind.list)).toBe(false);
      });
    });
  }

  it(`${name}: the buyer’s page needs the matching invoice, also for one that runs`, async () => {
    await kind.store();
    const wrong = { ...kind.body, receiveRequestId: 'another' };
    expect((await post(kind.page, wrong)).status).toBe(403);
    await post(kind.page, kind.body);
    expect((await post(kind.page, wrong)).status).toBe(403);
  });
}

it('a hidden sponsor stays hidden, whatever is repeated', async () => {
  await kinds.sponsor.store();
  await sponsors.activateSponsor(kv, 'p1');
  await sponsors.hideSponsor(kv, 'p1');
  kv.puts = [];
  for (const [handler, body] of [
    [sponsorPage, kinds.sponsor.body],
    [sponsorWebhook, { eventType: 'receive-request.receive-completed', data: { entityId: 'rr1' } }]
  ] as const) {
    const res = await (handler as unknown as (event: unknown) => Promise<Response>)({
      request: new Request('https://zap.cooking/x', { method: 'POST', body: JSON.stringify(body) }),
      platform: { env: { GATED_CONTENT: kv } }
    });
    expect(res.status).toBe(200);
  }
  expect(kv.puts).toEqual([]);
  expect(await kinds.sponsor.record()).toMatchObject({ status: 'hidden' });
  expect(await kinds.sponsor.shown()).toEqual([]);
});
