/**
 * The signature check, run on the Stripe build that Cloudflare loads.
 *
 * Stripe ships two builds. The one for Node can check a signature with or
 * without waiting; the one for Cloudflare only has the waiting version, and the
 * other call throws before it compares anything. Tests otherwise get the Node
 * build, so this file asks for the Cloudflare one by its path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('stripe', () =>
  vi.importActual('../../../../../node_modules/stripe/esm/stripe.esm.worker.js')
);

import Stripe from 'stripe';
import { POST } from './+server';

const SECRET = 'whsec_made_up_for_this_test';
const stripe = new Stripe('sk_test_made_up');

// An event the handler only logs, so nothing past the signature is involved.
const PAYLOAD = JSON.stringify({
  id: 'evt_made_up',
  type: 'customer.subscription.deleted',
  data: { object: { id: 'sub_made_up', status: 'canceled' } }
});

const now = () => Math.floor(Date.now() / 1000);

function sign(options: { secret?: string; timestamp?: number } = {}) {
  return stripe.webhooks.generateTestHeaderStringAsync({
    payload: PAYLOAD,
    secret: options.secret ?? SECRET,
    timestamp: options.timestamp ?? now()
  } as never);
}

async function send(signature: string, body = PAYLOAD) {
  const request = new Request('https://zap.cooking/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body
  });
  const res = await POST({
    request,
    platform: {
      env: {
        MEMBERSHIP_ENABLED: 'true',
        STRIPE_SECRET_KEY: 'sk_test_made_up',
        STRIPE_WEBHOOK_SECRET: SECRET
      }
    }
  } as never);
  return { status: res.status, body: await res.json() };
}

let logged: ReturnType<typeof vi.spyOn>;

/** Refused, and because of this comparison rather than an earlier failure. */
function expectRefused(res: { status: number; body: unknown }, reason: string) {
  expect(res).toEqual({ status: 401, body: { error: 'Invalid signature' } });
  expect(logged.mock.calls[0][1]).toContain(reason);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Stripe webhook signature on the Cloudflare build', () => {
  it('is testing the Cloudflare build', async () => {
    const signature = await sign();
    expect(() => stripe.webhooks.constructEvent(PAYLOAD, signature, SECRET)).toThrow(
      'cannot be used in a synchronous context'
    );
  });

  it('accepts a correctly signed event', async () => {
    expect(await send(await sign())).toEqual({ status: 200, body: { received: true } });
    expect(logged).not.toHaveBeenCalled();
  });

  it('refuses an event signed with another secret', async () => {
    expectRefused(await send(await sign({ secret: 'whsec_someone_else' })), 'No signatures found');
  });

  it('refuses a body changed after signing', async () => {
    const changed = PAYLOAD.replace('sub_made_up', 'sub_changed');
    expectRefused(await send(await sign(), changed), 'No signatures found');
  });

  it('refuses a correct signature that is too old', async () => {
    expectRefused(await send(await sign({ timestamp: now() - 600 })), 'outside the tolerance zone');
  });
});
