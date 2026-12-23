/** What a sponsor placement costs, and which ones can be bought, on the real routes and store with a made-up KV. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const strike = vi.hoisted(() => ({ createInvoice: vi.fn(), receives: vi.fn() }));
vi.mock('$lib/strikeService.server', () => ({
  createInvoice: strike.createInvoice,
  getReceiveRequestReceives: strike.receives
}));

import * as sponsors from '$lib/sponsorStore.server';
import { POST as createInvoice } from './create-invoice/+server';
import { POST as verifyPayment } from './verify-payment/+server';

const START = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const data = new Map<string, string>();
const kv = {
  get: async (key: string) => data.get(key) ?? null,
  put: vi.fn(async (key: string, value: string) => void data.set(key, value)),
  delete: async (key: string) => void data.delete(key)
};
const ad = {
  title: 'Jam',
  description: '',
  imageUrl: 'https://img.example/a.jpg',
  linkUrl: 'https://shop.example',
  buyerPubkey: 'b'.repeat(64)
};
const post = (handler: unknown, body: unknown) =>
  (handler as (event: unknown) => Promise<Response>)({
    request: new Request('https://zap.cooking/x', { method: 'POST', body: JSON.stringify(body) }),
    platform: { env: { GATED_CONTENT: kv } }
  });

beforeEach(() => {
  data.clear();
  kv.put.mockClear();
  vi.useFakeTimers({ now: START });
  strike.receives.mockReset().mockResolvedValue([{ state: 'COMPLETED' }]);
  strike.createInvoice.mockReset().mockResolvedValue({
    receiveRequestId: 'rr1',
    bolt11: { invoice: 'lnbc-made-up', paymentHash: 'h' }
  });
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the Headline Banner', () => {
  for (const [name, body] of [
    ['a complete request', { ...ad, tier: 'headline', durationKey: '24h' }],
    ['a request with nothing else in it', { tier: 'headline' }]
  ] as const) {
    it(`is refused: ${name}`, async () => {
      const res = await post(createInvoice, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "The Headline Banner isn't sold online. Email support@zap.cooking."
      });
      expect(strike.createInvoice).not.toHaveBeenCalled();
      expect(kv.put).not.toHaveBeenCalled();
    });
  }

  for (const [durationKey, days] of [
    ['24h', 1],
    ['3d', 3],
    ['7d', 7],
    ['14d', 14],
    ['30d', 30]
  ] as const) {
    it(`still starts for ${durationKey} when an earlier invoice is paid`, async () => {
      await sponsors.storeSponsor(kv as never, {
        ...ad,
        id: 'old',
        tier: 'headline',
        durationKey,
        amountSats: 1550,
        receiveRequestId: 'rr1',
        paymentHash: 'h',
        status: 'pending',
        createdAt: START,
        activatedAt: null,
        expiresAt: null
      });
      const res = await post(verifyPayment, { sponsorId: 'old', receiveRequestId: 'rr1' });
      expect(res.status).toBe(200);
      expect(await sponsors.getActiveSponsors(kv as never, 'headline')).toMatchObject([
        { id: 'old', status: 'active', expiresAt: START + days * DAY }
      ]);
    });
  }
});

describe('the Kitchen Card', () => {
  for (const [durationKey, sats, btc] of [
    ['24h', 2500, '0.00002500'],
    ['3d', 6000, '0.00006000'],
    ['7d', 12500, '0.00012500'],
    ['14d', 21000, '0.00021000'],
    ['30d', 37500, '0.00037500']
  ] as const) {
    it(`costs its listed ${sats} sats for ${durationKey}`, async () => {
      const res = await post(createInvoice, { ...ad, tier: 'kitchen_card', durationKey });
      expect(res.status).toBe(200);
      const { sponsorId, amountSats } = await res.json();
      expect(amountSats).toBe(sats);
      expect(strike.createInvoice.mock.calls[0].slice(0, 2)).toEqual([btc, 'BTC']);
      expect(await sponsors.getSponsor(kv as never, sponsorId)).toMatchObject({
        tier: 'kitchen_card',
        durationKey,
        amountSats: sats,
        status: 'pending'
      });
    });
  }

  it('is the only placement sold: any other tier is refused', async () => {
    for (const tier of [undefined, 'featured']) {
      expect((await post(createInvoice, { ...ad, tier, durationKey: '24h' })).status).toBe(400);
    }
    expect(strike.createInvoice).not.toHaveBeenCalled();
  });
});
