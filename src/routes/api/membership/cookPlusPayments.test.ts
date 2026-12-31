/**
 * Paying for Cook+: every payment counts once, whoever reports it and however
 * often, and an account that shouldn't pay isn't asked to.
 *
 * The real routes run against a stand-in for Pantry (src/test/fakePantry.ts)
 * and pretend Stripe and Strike accounts.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '$env/dynamic/private';
import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { PAYMENTS_RECORDED_SINCE } from '$lib/membershipPayments.server';
import { PRO_KITCHEN_CLOSED } from '$lib/membership/checkoutNotice';
import { normalizeUrl, sha256Hex } from '$lib/nip98';
import { FakePantry } from '../../../test/fakePantry';

const stripe = vi.hoisted(() => ({
  sessions: new Map<string, any>(),
  subscriptions: [] as any[],
  created: [] as any[],
  refunded: new Set<string>(),
  down: false
}));
const strike = vi.hoisted(() => ({ receives: vi.fn(), createInvoice: vi.fn() }));
const invoices = vi.hoisted(() => new Map<string, any>());

vi.mock('stripe', () => {
  const ok = <T>(value: T) => {
    if (stripe.down) throw new Error('Stripe is down');
    return value;
  };
  class StripeStub {
    webhooks = { constructEventAsync: async (raw: string) => JSON.parse(raw) };
    checkout = {
      sessions: {
        retrieve: async (id: string) => ok(stripe.sessions.get(id)),
        create: async (params: any) => {
          stripe.created.push(params);
          return { id: 'cs_new', url: 'https://stripe.test/cs_new' };
        }
      }
    };
    subscriptions = {
      search: async ({ query }: { query: string }) =>
        ok({
          data: stripe.subscriptions.filter(
            (s: any) => !s.notIndexed && query.includes(`'${s.metadata.pubkey}'`)
          )
        }),
      retrieve: async (id: string) => {
        const found = ok(stripe.subscriptions.find((s: any) => s.id === id));
        if (!found)
          throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
        return found;
      }
    };
    invoicePayments = {
      list: async ({ invoice }: { invoice: string }) =>
        ok({
          data: [
            {
              payment: {
                payment_intent: { latest_charge: { refunded: stripe.refunded.has(invoice) } }
              }
            }
          ]
        })
    };
  }
  return { default: StripeStub };
});
vi.mock('$lib/strikeService.server', () => ({
  getReceiveRequestReceives: strike.receives,
  createInvoice: strike.createInvoice,
  handleWebhook: async () => ({})
}));
vi.mock('$lib/bitcoinPrice.server', () => ({ getBitcoinPrice: async () => 100_000 }));
vi.mock('$lib/invoiceMetadataStore.server', async (original: () => Promise<object>) => ({
  ...(await original()),
  getInvoiceMetadata: async (_: unknown, id: string) => invoices.get(id) ?? null
}));

import { POST as completeCard } from './complete-payment/+server';
import { POST as verifyLightning } from './verify-lightning-payment/+server';
import { POST as strikeWebhook } from './strike-webhook/+server';
import { POST as createInvoice } from './create-lightning-invoice/+server';
import { POST as stripeWebhook } from '../stripe/webhook/+server';
import { POST as createSession } from '../stripe/create-session/+server';
import { POST as openPortal } from '../stripe/create-portal-session/+server';

const DAY = 86_400_000;
const NOW = new Date(PAYMENTS_RECORDED_SINCE.getTime() + 30 * DAY);
const secretKey = generateSecretKey();
const ME = getPublicKey(secretKey);
const OTHER = 'cd'.repeat(32);

let pantry: FakePantry;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  pantry = new FakePantry();
  vi.stubGlobal('fetch', pantry.fetch);
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  stripe.sessions.clear();
  stripe.subscriptions = [];
  stripe.created = [];
  stripe.refunded.clear();
  stripe.down = false;
  invoices.clear();
  strike.receives.mockReset().mockResolvedValue([{ state: 'COMPLETED' }]);
  strike.createInvoice.mockReset().mockResolvedValue({
    receiveRequestId: 'rr_new',
    bolt11: { invoice: 'lnbc1', paymentHash: 'h1' }
  });
  env.STRIPE_SECRET_KEY = 'sk_test';
});
afterEach(() => {
  delete env.STRIPE_SECRET_KEY;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function call(
  handler: (event: never) => unknown,
  body: unknown,
  opts: { signedBy?: Uint8Array; settings?: Record<string, string | undefined> } = {}
) {
  const url = 'https://zap.cooking/api/x';
  const text = JSON.stringify(body);
  const headers: Record<string, string> = { 'stripe-signature': 's', 'x-webhook-signature': 's' };
  if (opts.signedBy) {
    const event = finalizeEvent(
      {
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [
          ['u', normalizeUrl(url)],
          ['method', 'POST'],
          ['payload', await sha256Hex(new TextEncoder().encode(text))]
        ]
      },
      opts.signedBy
    );
    headers.Authorization = `Nostr ${btoa(JSON.stringify(event))}`;
  }
  const res = (await handler({
    request: new Request(url, { method: 'POST', headers, body: text }),
    platform: {
      env: {
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 's',
        STRIPE_SECRET_KEY: 'sk_test',
        STRIPE_WEBHOOK_SECRET: 'w',
        STRIKE_WEBHOOK_SECRET: 'w',
        STRIKE_API_KEY: 'k',
        ...opts.settings
      }
    }
  } as never)) as Response;
  return { status: res.status, body: await res.json() };
}

/** A paid card checkout, and the two ways we hear about it. */
function card(id: string, over: Record<string, any> = {}) {
  const session = {
    id,
    created: Date.now() / 1000,
    payment_status: 'paid',
    subscription: `sub_${id}`,
    invoice: `in_${id}`,
    ...over,
    metadata: { pubkey: ME, tier: 'cook', period: 'annual', ...over.metadata }
  };
  stripe.sessions.set(id, session);
  return {
    page: (pubkey = ME) => call(completeCard, { sessionId: id, pubkey }),
    webhook: (settings?: Record<string, string | undefined>) =>
      call(
        stripeWebhook,
        { id: 'evt', type: 'checkout.session.completed', data: { object: session } },
        { settings }
      )
  };
}

function lightning(id: string, over: Record<string, unknown> = {}) {
  invoices.set(id, {
    pubkey: ME,
    tier: 'cook',
    period: 'annual',
    product: 'membership',
    receiveRequestId: id,
    createdAt: Date.now(),
    ...over
  });
  return {
    page: () =>
      call(verifyLightning, { receiveRequestId: id, pubkey: ME, tier: 'cook', period: 'annual' }),
    webhook: (settings?: Record<string, string | undefined>) =>
      call(
        strikeWebhook,
        { eventType: 'receive-request.receive-completed', data: { entityId: id } },
        { settings }
      )
  };
}

const renewalEvent = (id: string, subscription: string, tier = 'cook') =>
  call(stripeWebhook, {
    id: 'evt',
    type: 'invoice.paid',
    data: {
      object: {
        id,
        created: Date.now() / 1000,
        billing_reason: 'subscription_cycle',
        parent: {
          subscription_details: {
            subscription,
            metadata: { pubkey: ME, tier, period: 'monthly' }
          }
        }
      }
    }
  });

const subscription = (over: Record<string, unknown> = {}) => ({
  id: 'sub_mine',
  customer: 'cus_mine',
  status: 'active',
  cancel_at_period_end: false,
  cancel_at: null,
  metadata: { pubkey: ME },
  items: { data: [{ current_period_end: Date.UTC(2027, 5, 3, 12) / 1000 }] },
  ...over
});

/** The end date in whole months from today. */
function monthsLeft(pubkey = ME): number {
  const end = new Date(pantry.find(pubkey)!.subscription_end);
  return Math.round((end.getTime() - Date.now()) / (30.44 * DAY));
}

for (const [name, pay] of [
  ['card', card],
  ['Lightning', lightning]
] as const) {
  describe(`a Cook+ payment by ${name}`, () => {
    for (const order of ['page first', 'webhook first', 'both at once', 'repeatedly'] as const) {
      it(`counts once: ${order}`, async () => {
        const payment = pay('p1');
        if (order === 'page first') {
          await payment.page();
          await payment.webhook();
        } else if (order === 'webhook first') {
          await payment.webhook();
          await payment.page();
        } else if (order === 'both at once') {
          await payment.webhook().then(() => {}); // Loads the mocked modules once.
          pantry.payments = [];
          pantry.rows = [];
          pantry.claims = [];
          pantry.names.clear();
          await Promise.all([payment.page(), payment.webhook(), payment.page()]);
        } else {
          for (let i = 0; i < 3; i++) await payment.page();
          for (let i = 0; i < 3; i++) await payment.webhook();
        }
        expect(monthsLeft()).toBe(12);
        expect(pantry.payments).toHaveLength(1);
        expect(pantry.claims).toEqual([]);
        const again = await payment.page();
        expect(again.status).toBe(200);
        expect(again.body.success).toBe(true);
        // They choose their own name, on the page after payment.
        expect(again.body).toMatchObject({ nip05Username: null, canChooseName: true });
      });
    }

    it('adds time to a membership that is still running', async () => {
      await pay('p1').page();
      await pay('p2', { subscription: undefined }).page();
      expect(monthsLeft()).toBe(24);
    });

    it('counts an earlier payment once, even after a later one', async () => {
      const first = pay('p1', { subscription: undefined });
      await first.page();
      await pay('p2', { subscription: undefined }).page();
      await first.page();
      await first.webhook();
      expect(monthsLeft()).toBe(24);
    });

    it('updates how they pay', async () => {
      pantry.add({ pubkey: ME, payment_id: 'x', payment_method: 'something_else' });
      await pay('p1').page();
      expect(pantry.find(ME)?.payment_method).toBe(name === 'card' ? 'stripe' : 'lightning_strike');
    });

    it('keeps the name a member has when they renew', async () => {
      pantry.add({ pubkey: ME, payment_id: 'x' });
      pantry.names.set(ME, 'ana');
      const { body } = await pay('p1').page();
      expect(pantry.claims).toEqual([]);
      expect(body).toMatchObject({ nip05Username: 'ana', canChooseName: false });
    });

    for (const failure of ['error', 'lost'] as const) {
      it(`the page can try again after Pantry fails (${failure}), and it counts once`, async () => {
        const payment = pay('p1');
        pantry.failNext = failure;
        const first = await payment.page();
        expect(first.status).toBe(503);
        expect(first.body.notice).toEqual({ kind: 'unconfirmed' });
        expect((await payment.page()).status).toBe(200);
        expect(monthsLeft()).toBe(12);
      });

      it(`the webhook asks for another delivery after Pantry fails (${failure})`, async () => {
        const payment = pay('p1');
        pantry.failNext = failure;
        expect((await payment.webhook()).status).toBe(500);
        expect((await payment.webhook()).status).toBe(200);
        expect(monthsLeft()).toBe(12);
      });
    }

    it('registers nothing with a Pantry that has no payments yet', async () => {
      pantry.old = true;
      expect((await pay('p1').page()).body.notice).toEqual({ kind: 'unconfirmed' });
      expect((await pay('p1').webhook()).status).toBe(500);
      expect(pantry.rows).toEqual([]);
    });

    it('is retried while the website has no Pantry password', async () => {
      const without = { RELAY_API_SECRET: undefined };
      expect((await pay('p1').webhook(without)).status).toBe(500);
    });

    it('of a Founder is held, and their seat stays', async () => {
      pantry.add({ pubkey: ME, payment_id: 'genesis_7' });
      const before = { ...pantry.find(ME) };
      const { status, body } = await pay('p1').page();
      expect(status).toBe(409);
      expect(body.notice).toEqual({ kind: 'held' });
      expect((await pay('p1').webhook()).status).toBe(200);
      expect(pantry.find(ME)).toEqual(before);
    });

    for (const tier of ['cook', 'pro'] as const) {
      it(`(${tier}) that is held stops being a question once it is handled`, async () => {
        pantry.add({ pubkey: ME, payment_id: 'genesis_7' });
        const payment = pay('p1', { tier, metadata: { tier } });
        for (let i = 0; i < 2; i++) {
          const { status, body } = await payment.page();
          expect([status, body.notice]).toEqual([409, { kind: 'held' }]);
        }
        pantry.handled.add('p1');
        const { status, body } = await payment.page();
        expect([status, body.notice]).toEqual([410, { kind: 'ended' }]);
        expect((await payment.webhook()).status).toBe(200);
        expect(pantry.payments).toHaveLength(1);
      });
    }

    it('of a cancelled Founder is held, and does not give the seat back', async () => {
      pantry.add({ pubkey: ME, payment_id: 'genesis_7', status: 'cancelled' });
      expect((await pay('p1').page()).body.notice).toEqual({ kind: 'held' });
      expect(pantry.find(ME)?.status).toBe('cancelled');
    });

    it('from before payments were recorded does not count again', async () => {
      const paid = PAYMENTS_RECORDED_SINCE.getTime() - 100 * DAY;
      const when = name === 'card' ? { created: paid / 1000 } : { createdAt: paid };
      const end = new Date(paid + 365 * DAY).toISOString();
      pantry.add({ pubkey: ME, payment_id: 'cook_stripe_1', subscription_end: end });
      expect((await pay('old', when).page()).status).toBe(200);
      expect(pantry.find(ME)?.subscription_end).toBe(end);
    });
  });
}

describe('a card payment', () => {
  it('opened again after its membership ended gives no free term', async () => {
    const old = { created: Date.now() / 1000 - 500 * 86_400 };
    pantry.add({
      pubkey: ME,
      status: 'expired',
      payment_id: 'cook_stripe_1',
      subscription_end: new Date(Date.now() - 135 * DAY).toISOString()
    });
    const { status, body } = await card('old', old).page();
    expect(status).toBe(410);
    expect(body.notice).toEqual({ kind: 'ended' });
    expect(pantry.find(ME)?.status).toBe('expired');
  });

  it('that was refunded registers nothing', async () => {
    stripe.refunded.add('in_p1');
    expect((await card('p1').page()).status).toBe(400);
    expect((await card('p1').webhook()).status).toBe(200);
    expect(pantry.payments).toEqual([]);
  });

  // ZC-SEC-009
  describe("must name the account it's for", () => {
    for (const [what, pubkey] of [
      ['no account', undefined],
      ['an empty account', ''],
      ['another account', OTHER]
    ] as const) {
      it(`${what}: refused, and nothing reaches Pantry`, async () => {
        const send = vi.spyOn(pantry, 'fetch');
        vi.stubGlobal('fetch', send);
        const { status, body } = await card('p1', { metadata: { pubkey } }).page();
        expect(status).toBe(403);
        expect(body.notice).toEqual({ kind: 'unmatched' });
        expect(send).not.toHaveBeenCalled();
      });
    }

    it('no details at all: refused', async () => {
      const payment = card('p1');
      stripe.sessions.get('p1').metadata = null;
      expect((await payment.page()).status).toBe(403);
      expect(pantry.payments).toEqual([]);
    });

    it('the webhook registers nothing for one with no account', async () => {
      const { status } = await card('p1', { metadata: { pubkey: undefined } }).webhook();
      expect(status).toBe(200);
      expect(pantry.payments).toEqual([]);
    });

    it('the right account counts, also with capital letters in the key', async () => {
      expect((await card('p1').page()).status).toBe(200);
      expect((await card('p1').page(ME.toUpperCase())).status).toBe(200);
      const capitals = card('p2', {
        subscription: undefined,
        metadata: { pubkey: ME.toUpperCase() }
      });
      expect((await capitals.page()).status).toBe(200);
      expect(pantry.payments).toHaveLength(2);
      expect(monthsLeft()).toBe(24);
    });
  });

  it('of one of the first Founders is held, though Pantry has no seat for them', async () => {
    const [founder] = FIXED_FOUNDERS;
    const payment = card('p1', { metadata: { pubkey: founder } });
    expect((await payment.page(founder)).body.notice).toEqual({ kind: 'held' });
    expect(pantry.payments[0].reason).toBe('fixed_founder');
  });

  it('for a second subscription is held while the first one renews', async () => {
    stripe.subscriptions = [subscription({ id: 'sub_p1', notIndexed: true })];
    await card('p1').page();
    const second = card('p2');
    expect((await second.page()).body.notice).toEqual({ kind: 'held' });
    expect((await second.webhook()).status).toBe(200);
    expect(monthsLeft()).toBe(12);
    expect(pantry.payments.map((p) => p.state)).toEqual(['applied', 'held']);

    // So is everything that second subscription charges later.
    expect((await renewalEvent('in_later', 'sub_p2')).status).toBe(200);
    expect(monthsLeft()).toBe(12);
  });

  it('for a new subscription counts when the old one no longer renews', async () => {
    stripe.subscriptions = [subscription({ id: 'sub_p1', cancel_at_period_end: true })];
    await card('p1').page();
    expect((await card('p2').page()).status).toBe(200);
    expect(monthsLeft()).toBe(24);
  });

  it('waits when Stripe cannot say whether the other subscription renews', async () => {
    await card('p1').page();
    const second = card('p2');
    stripe.down = true;
    expect((await second.webhook()).status).toBe(500);
    expect(pantry.payments).toHaveLength(1);
  });

  it('renewing by itself adds a month, once', async () => {
    await card('p1', { metadata: { period: 'monthly' } }).page();
    for (let i = 0; i < 3; i++) expect((await renewalEvent('in_1', 'sub_p1')).status).toBe(200);
    expect(monthsLeft()).toBe(2);
    pantry.down = true;
    expect((await renewalEvent('in_2', 'sub_p1')).status).toBe(500);
  });
});

describe('Pro Kitchen, bought before it closed', () => {
  const over = { tier: 'pro', metadata: { tier: 'pro' } };
  for (const [name, pay] of [
    ['card', card],
    ['Lightning', lightning]
  ] as const) {
    for (const first of ['page', 'webhook'] as const) {
      it(`by ${name} still counts, once (${first} first)`, async () => {
        const payment = pay('p1', over);
        const steps = [payment.page, payment.webhook];
        if (first === 'webhook') steps.reverse();
        for (const step of steps) expect((await step()).status).toBe(200);
        expect(monthsLeft()).toBe(12);
        expect(pantry.payments).toHaveLength(1);
        const { body } = await payment.page();
        expect(body.message).toContain('Pro Kitchen');
      });
    }
  }

  it('still renews by card', async () => {
    await card('p1', { metadata: { tier: 'pro', period: 'monthly' } }).page();
    for (let i = 0; i < 2; i++) {
      expect((await renewalEvent('in_1', 'sub_p1', 'pro')).status).toBe(200);
    }
    expect(monthsLeft()).toBe(2);
  });
});

describe('opening a checkout', () => {
  const checkout = {
    tier: 'cook',
    period: 'annual',
    successUrl: 'https://zap.cooking/a',
    cancelUrl: 'https://zap.cooking/b',
    pubkey: ME
  };
  const openCard = (over: object = {}, signedBy: Uint8Array | undefined = secretKey) =>
    call(createSession, { ...checkout, ...over }, { signedBy });
  const openLightning = (signedBy?: Uint8Array) =>
    call(createInvoice, { pubkey: ME, tier: 'cook', period: 'annual' }, { signedBy });

  it('by card works for a signed request, and saves the key in lowercase', async () => {
    const { status, body } = await openCard({ pubkey: ME.toUpperCase() });
    expect(status).toBe(200);
    expect(body.url).toBe('https://stripe.test/cs_new');
    expect(stripe.created[0].metadata.pubkey).toBe(ME);
    expect(stripe.created[0].subscription_data.metadata.pubkey).toBe(ME);
  });

  for (const [what, pubkey] of [
    ['no key', undefined],
    ['an npub', 'npub1xyz'],
    ['a short key', ME.slice(1)]
  ]) {
    it(`by card is refused with ${what}`, async () => {
      expect((await openCard({ pubkey })).status).toBe(400);
      expect(stripe.created).toEqual([]);
    });
  }

  it('by card is refused unsigned, or signed by someone else, and tells them nothing', async () => {
    stripe.subscriptions = [subscription()];
    for (const signer of [null as never, generateSecretKey()]) {
      const { status, body } = await openCard({}, signer);
      expect(status).toBe(403);
      expect(body.notice).toBeUndefined();
    }
    expect(stripe.created).toEqual([]);
  });

  const renews = { kind: 'renews', date: '2027-06-03T12:00:00.000Z' };
  const failed = { kind: 'renewal-failed' };
  for (const [what, over, notice] of [
    ['renews', {}, renews],
    ['is in a trial', { status: 'trialing' }, renews],
    ['failed and is being retried', { status: 'past_due' }, failed],
    ['is unpaid', { status: 'unpaid' }, failed],
    [
      'is being retried, with renewal off',
      { status: 'past_due', cancel_at_period_end: true },
      failed
    ],
    ['has renewal turned off', { cancel_at_period_end: true }, null],
    ['is set to end', { cancel_at: 1_900_000_000 }, null],
    ['was cancelled', { status: 'canceled' }, null],
    ['belongs to someone else', { metadata: { pubkey: OTHER } }, null]
  ] as [string, Record<string, unknown>, object | null][]) {
    it(`when a subscription ${what}: ${notice ? 'stops' : 'opens'}`, async () => {
      stripe.subscriptions = [subscription({ status: 'canceled' }), subscription(over)];
      for (const { status, body } of [await openCard(), await openLightning(secretKey)]) {
        expect(status).toBe(notice ? 409 : 200);
        expect(body.notice).toEqual(notice ?? undefined);
      }
      expect(stripe.created).toHaveLength(notice ? 0 : 1);
      expect(strike.createInvoice).toHaveBeenCalledTimes(notice ? 0 : 1);
    });
  }

  it('by Lightning says nothing about the card unless the member signed', async () => {
    stripe.subscriptions = [subscription()];
    for (const signer of [undefined, generateSecretKey()]) {
      const { status, body } = await openLightning(signer);
      expect(status).toBe(200);
      expect(body.notice).toBeUndefined();
    }
  });

  for (const [what, setUp, kind] of [
    ['a Founder', () => pantry.add({ pubkey: ME, payment_id: 'genesis_7' }), 'founder'],
    [
      'a cancelled Founder',
      () => pantry.add({ pubkey: ME, payment_id: 'genesis_7', status: 'cancelled' }),
      'contact'
    ]
  ] as const) {
    it(`is refused for ${what}, by card and by Lightning`, async () => {
      setUp();
      for (const { status, body } of [await openCard(), await openLightning()]) {
        expect(status).toBe(409);
        expect(body.notice).toEqual({ kind });
      }
      expect(stripe.created).toEqual([]);
      expect(strike.createInvoice).not.toHaveBeenCalled();
    });
  }

  it('for Pro Kitchen is refused, by card and by Lightning', async () => {
    const pro = { pubkey: ME, tier: 'pro', period: 'annual' };
    for (const { status, body } of [
      await openCard({ tier: 'pro' }),
      await call(createInvoice, pro),
      await call(createInvoice, pro, { signedBy: secretKey })
    ]) {
      expect(status).toBe(410);
      expect(body).toEqual({ error: PRO_KITCHEN_CLOSED });
    }
    expect(stripe.created).toEqual([]);
    expect(strike.createInvoice).not.toHaveBeenCalled();
  });

  it('is refused for the first Founders, whatever Pantry has saved', async () => {
    const { status, body } = await call(createInvoice, {
      pubkey: FIXED_FOUNDERS[3],
      tier: 'cook',
      period: 'monthly'
    });
    expect(status).toBe(409);
    expect(body.notice).toEqual({ kind: 'founder' });
  });

  for (const [what, setUp] of [
    ['Pantry is down', () => (pantry.down = true)],
    [
      'Pantry cannot register payments yet',
      () => {
        pantry.add({ pubkey: ME, payment_id: 'x' });
        pantry.old = true;
      }
    ],
    ['Stripe is down', () => (stripe.down = true)]
  ] as const) {
    it(`does not happen while ${what}, and says nothing about a payment`, async () => {
      setUp();
      for (const { status, body } of [await openCard(), await openLightning(secretKey)]) {
        expect(status).toBe(503);
        expect(body.error).not.toMatch(/pa(y|id)|charge/i);
      }
      expect(stripe.created).toEqual([]);
      expect(strike.createInvoice).not.toHaveBeenCalled();
    });
  }
});

it('billing opens the customer whose card can be charged, not an old one', async () => {
  const opened: string[] = [];
  const Stripe = (await import('stripe')).default;
  (Stripe.prototype as any).billingPortal = {
    sessions: {
      create: async ({ customer }: { customer: string }) => {
        opened.push(customer);
        return { url: 'https://billing.test' };
      }
    }
  };
  stripe.subscriptions = [
    subscription({ customer: 'cus_old', status: 'canceled' }),
    subscription({ customer: 'cus_now', status: 'past_due' })
  ];
  const body = { pubkey: ME, returnUrl: 'https://zap.cooking/membership' };
  expect((await call(openPortal, body, { signedBy: secretKey })).status).toBe(200);
  expect(opened).toEqual(['cus_now']);
});
