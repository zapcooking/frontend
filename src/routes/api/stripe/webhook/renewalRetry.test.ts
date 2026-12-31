/**
 * What the renewal path answers Stripe, and why the answer matters.
 *
 * Stripe redelivers on any non-2xx and on timeout, and STOPS on a 2xx. So the
 * status code is the whole retry policy: a 200 on a renewal that did not happen
 * drops it permanently, and the member is billed and locked out with nothing but
 * a log line. The handler therefore has to split two cases that look alike from
 * inside a `catch`:
 *
 *  - it CANNOT ever work (absent/invalid metadata) → 200, because a redelivery
 *    carries the same absent metadata.
 *  - it could work later (misconfigured secret, relay down) → non-2xx, because a
 *    redelivery over Stripe's ~3-day window can outlive the outage.
 *
 * These tests pin that split. They exist because the missing-`RELAY_API_SECRET`
 * branch was on the wrong side of it, and no test in this repo reached the
 * handler at all — `stripeRenewal.test.ts` covers the decision, but
 * doesn't see which status the endpoint returns.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from '$env/dynamic/private';

const mocks = vi.hoisted(() => ({
  registerCookPayment: vi.fn(),
  invoicePayments: vi.fn()
}));

vi.mock('$lib/membershipPayments.server', async (original: () => Promise<object>) => ({
  ...(await original()),
  registerCookPayment: mocks.registerCookPayment
}));

// The stub hands the parsed body straight back as the event, and says what was
// paid on the invoice.
vi.mock('stripe', () => {
  class StripeStub {
    webhooks = {
      constructEventAsync: async (rawBody: string) => JSON.parse(rawBody)
    };
    invoicePayments = { list: mocks.invoicePayments };
  }
  return { default: StripeStub };
});

import { POST } from './+server';

const PUBKEY = 'a'.repeat(64);

/** A renewal invoice that `planRenewalFromInvoice` accepts outright. */
function renewalInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'in_renewal_1',
    customer: 'cus_1',
    billing_reason: 'subscription_cycle',
    parent: {
      subscription_details: {
        subscription: 'sub_1',
        metadata: { pubkey: PUBKEY, tier: 'cook', period: 'monthly' }
      }
    },
    ...overrides
  };
}

function post(invoice: unknown, platformEnv: Record<string, string> = {}) {
  const request = new Request('https://zap.cooking/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'sig' },
    body: JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: invoice } })
  });
  return POST({
    request,
    platform: {
      env: {
        MEMBERSHIP_ENABLED: 'true',
        STRIPE_SECRET_KEY: 'sk_test',
        STRIPE_WEBHOOK_SECRET: 'whsec_test',
        ...platformEnv
      }
    }
  } as never);
}

beforeEach(() => {
  mocks.registerCookPayment.mockReset().mockResolvedValue({ status: 'active' });
  mocks.invoicePayments.mockReset().mockResolvedValue({ data: [] });
  // envMock is shared and mutable; RELAY_API_SECRET must be absent unless a test
  // puts it there, or the misconfiguration case silently stops being one.
  delete env.RELAY_API_SECRET;
});

describe('invoice.paid retry semantics', () => {
  it('500s without RELAY_API_SECRET so Stripe redelivers once it is bound', async () => {
    const res = await post(renewalInvoice());

    expect(res.status).toBe(500);
    // Nothing was attempted, so nothing to reconcile — only the retry is owed.
    expect(mocks.registerCookPayment).not.toHaveBeenCalled();
  });

  it('reads RELAY_API_SECRET from process env when platform has none', async () => {
    env.RELAY_API_SECRET = 'from-env';

    const res = await post(renewalInvoice());

    expect(res.status).toBe(200);
    expect(mocks.registerCookPayment.mock.calls[0][1]).toBe('from-env');
  });

  it('200s and applies the renewal when the secret is bound', async () => {
    const res = await post(renewalInvoice(), { RELAY_API_SECRET: 'shh' });

    expect(res.status).toBe(200);
    expect(mocks.registerCookPayment.mock.calls[0][0]).toMatchObject({
      id: 'stripe_renewal_in_renewal_1',
      pubkey: PUBKEY,
      period: 'monthly',
      subscriptionId: 'sub_1',
      renewal: true
    });
  });

  it('200s on a metadata skip even with no secret — the secret check is downstream', async () => {
    // The discrimination the fix turns on: this invoice can never be renewed by
    // any redelivery, so it must NOT be dragged into the 500 path. If the secret
    // check ran before the decision, this would 500 forever on every unrelated
    // pre-metadata subscription's renewal.
    const res = await post(
      renewalInvoice({ parent: { subscription_details: { subscription: 'sub_old' } } })
    );

    expect(res.status).toBe(200);
    expect(mocks.registerCookPayment).not.toHaveBeenCalled();
  });

  it('200s on the first invoice of a subscription without touching the relay', async () => {
    const res = await post(renewalInvoice({ billing_reason: 'subscription_create' }), {
      RELAY_API_SECRET: 'shh'
    });

    expect(res.status).toBe(200);
    expect(mocks.registerCookPayment).not.toHaveBeenCalled();
  });

  it('500s when the relay call throws, so the renewal is redelivered', async () => {
    mocks.registerCookPayment.mockRejectedValue(new Error('Pantry did not register the payment: 503'));

    const res = await post(renewalInvoice(), { RELAY_API_SECRET: 'shh' });

    expect(res.status).toBe(500);
  });

  it('200s on a renewal that Pantry holds: a person has to look, not Stripe', async () => {
    mocks.registerCookPayment.mockResolvedValue({ status: 'held' });

    const res = await post(renewalInvoice(), { RELAY_API_SECRET: 'shh' });

    expect(res.status).toBe(200);
  });

  it('200s on a fully refunded renewal, and registers nothing', async () => {
    mocks.invoicePayments.mockResolvedValue({
      data: [{ payment: { payment_intent: { latest_charge: { refunded: true } } } }]
    });

    const res = await post(renewalInvoice(), { RELAY_API_SECRET: 'shh' });

    expect(res.status).toBe(200);
    expect(mocks.registerCookPayment).not.toHaveBeenCalled();
  });
});
