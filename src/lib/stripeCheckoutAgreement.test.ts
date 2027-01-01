/** Cook+ by card: what the buyer agrees to must match what Stripe is told to charge. */
import { beforeEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('$env/dynamic/private', () => ({ env: { STRIPE_SECRET_KEY: 'sk_test_made_up' } }));
vi.mock('stripe', () => ({
  default: class {
    checkout = { sessions: { create } };
  }
}));

import { createCheckoutSession } from './stripeService.server';

beforeEach(() => {
  create.mockReset().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' });
});

async function sent(period: 'annual' | 'monthly') {
  await createCheckoutSession({
    tier: 'cook',
    period,
    successUrl: 'https://a',
    cancelUrl: 'https://b'
  });
  return create.mock.calls[0][0];
}

it('yearly: the box is required and names the yearly charge', async () => {
  const session = await sent('annual');
  expect(session.consent_collection).toEqual({ terms_of_service: 'required' });
  expect(session.custom_text.terms_of_service_acceptance.message).toBe(
    "I agree that my card is charged today's total now, then $49 every year until I cancel. I can cancel on my membership page any time before the renewal date, and keep access until the end of the paid year. I agree to the [Terms](https://zap.cooking/terms)."
  );
  const price = session.line_items[0].price_data;
  expect([price.unit_amount, price.recurring.interval]).toEqual([4900, 'year']);
});

it('monthly: the box is required and names the monthly charge', async () => {
  const session = await sent('monthly');
  expect(session.consent_collection).toEqual({ terms_of_service: 'required' });
  expect(session.custom_text.terms_of_service_acceptance.message).toBe(
    "I agree that my card is charged today's total now, then $4.99 every month until I cancel. I can cancel on my membership page any time before the renewal date, and keep access until the end of the paid month. I agree to the [Terms](https://zap.cooking/terms)."
  );
  const price = session.line_items[0].price_data;
  expect([price.unit_amount, price.recurring.interval]).toEqual([499, 'month']);
});

it('promo codes still work', async () => {
  expect((await sent('annual')).allow_promotion_codes).toBe(true);
});

it('both plans take cards only', async () => {
  for (const period of ['annual', 'monthly'] as const) {
    create.mockClear();
    const session = await sent(period);
    expect(session.payment_method_types).toEqual(['card']);
    expect(session.wallet_options).toEqual({ link: { display: 'never' } });
  }
});

it('both plans charge in dollars, the price the box names', async () => {
  for (const period of ['annual', 'monthly'] as const) {
    create.mockClear();
    const session = await sent(period);
    expect(session.line_items[0].price_data.currency).toBe('usd');
    expect(session.adaptive_pricing).toEqual({ enabled: false });
  }
});
