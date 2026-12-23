import { describe, it, expect } from 'vitest';
import { planRenewalFromInvoice, renewalPaymentId, monthsForPeriod } from './stripeRenewal';

const PUBKEY = 'a'.repeat(64);

/**
 * An `invoice.paid` event body, shaped the way Stripe sends it on API version
 * 2025-12-15.clover: the subscription's metadata snapshot lives under
 * `parent.subscription_details.metadata`, not on the invoice itself.
 */
function invoice(
  overrides: {
    billing_reason?: string;
    metadata?: Record<string, string> | null;
    id?: string;
  } = {}
) {
  const { billing_reason = 'subscription_cycle', id = 'in_test123' } = overrides;
  const metadata =
    'metadata' in overrides
      ? overrides.metadata
      : { pubkey: PUBKEY, tier: 'cook', period: 'annual' };

  return {
    id,
    billing_reason,
    customer: 'cus_test123',
    parent: {
      type: 'subscription_details',
      subscription_details: {
        subscription: 'sub_test123',
        metadata
      }
    }
  };
}

describe('planRenewalFromInvoice', () => {
  it('renews on a recurring cycle', () => {
    const decision = planRenewalFromInvoice(invoice());

    expect(decision).toMatchObject({
      action: 'renew',
      pubkey: PUBKEY,
      subscriptionMonths: 12,
      paymentId: 'stripe_renewal_in_test123',
      period: 'annual',
      tier: 'cook'
    });
  });

  it('extends a monthly subscription by one month', () => {
    const decision = planRenewalFromInvoice(
      invoice({ metadata: { pubkey: PUBKEY, tier: 'cook', period: 'monthly' } })
    );

    expect(decision.action).toBe('renew');
    expect((decision as any).subscriptionMonths).toBe(1);
  });

  it('treats the legacy 2year period as twelve months', () => {
    const decision = planRenewalFromInvoice(
      invoice({ metadata: { pubkey: PUBKEY, tier: 'cook', period: '2year' } })
    );

    expect(decision.action).toBe('renew');
    expect((decision as any).subscriptionMonths).toBe(12);
  });

  // The sharp one. Stripe fires invoice.paid for the FIRST invoice of a
  // subscription too, with billing_reason 'subscription_create' — the same
  // payment checkout.session.completed already registered. If this ever starts
  // returning 'renew', every new card member silently gets double the term they
  // paid for, and it reads as generosity rather than as a bug.
  it('does not renew on the first invoice of a subscription', () => {
    const decision = planRenewalFromInvoice(invoice({ billing_reason: 'subscription_create' }));

    expect(decision).toMatchObject({
      action: 'skip',
      reason: 'not-a-renewal-cycle',
      value: 'subscription_create'
    });
  });

  it('does not renew on a proration from a plan change', () => {
    const decision = planRenewalFromInvoice(invoice({ billing_reason: 'subscription_update' }));

    expect(decision.action).toBe('skip');
    expect((decision as any).reason).toBe('not-a-renewal-cycle');
  });

  it('does not renew on a manual invoice', () => {
    const decision = planRenewalFromInvoice(invoice({ billing_reason: 'manual' }));

    expect(decision.action).toBe('skip');
    expect((decision as any).reason).toBe('not-a-renewal-cycle');
  });

  // A subscription created before subscription_data.metadata was added. Nothing
  // in the codebase can recover whose membership this is; the handler logs it
  // for manual reconciliation. It must never guess.
  it('skips with no-pubkey when the subscription carries no metadata', () => {
    const decision = planRenewalFromInvoice(invoice({ metadata: null }));

    expect(decision).toMatchObject({ action: 'skip', reason: 'no-pubkey' });
  });

  // A webhook endpoint carries its own api_version, independent of the SDK, and
  // an endpoint pinned before Basil (2025-03-31) delivers the metadata snapshot
  // on the invoice itself with no `parent` at all. Without the fallback every
  // renewal on such an endpoint skips as no-pubkey — silent, permanent, and in
  // the money direction.
  it('renews on the pre-Basil shape, where subscription_details is on the invoice', () => {
    const decision = planRenewalFromInvoice({
      id: 'in_test123',
      billing_reason: 'subscription_cycle',
      customer: 'cus_test123',
      subscription_details: {
        subscription: 'sub_test123',
        metadata: { pubkey: PUBKEY, tier: 'cook', period: 'annual' }
      }
    });

    expect(decision).toMatchObject({
      action: 'renew',
      pubkey: PUBKEY,
      subscriptionMonths: 12,
      paymentId: 'stripe_renewal_in_test123',
      period: 'annual',
      tier: 'cook'
    });
  });

  // The Basil snapshot wins when both are present: it is the one Stripe
  // documents as immutable, and a mutable fallback must not shadow it.
  it('prefers parent.subscription_details when both shapes are present', () => {
    const decision = planRenewalFromInvoice({
      id: 'in_test123',
      billing_reason: 'subscription_cycle',
      parent: {
        subscription_details: {
          metadata: { pubkey: PUBKEY, tier: 'cook', period: 'annual' }
        }
      },
      subscription_details: {
        metadata: { pubkey: 'b'.repeat(64), tier: 'pro', period: 'monthly' }
      }
    });

    expect(decision.action).toBe('renew');
    expect((decision as any).pubkey).toBe(PUBKEY);
    expect((decision as any).subscriptionMonths).toBe(12);
  });

  it('skips with no-pubkey when parent is absent entirely', () => {
    const decision = planRenewalFromInvoice({
      id: 'in_test123',
      billing_reason: 'subscription_cycle'
    });

    expect(decision).toMatchObject({ action: 'skip', reason: 'no-pubkey' });
  });

  it('rejects a malformed pubkey rather than passing it to the relay', () => {
    const decision = planRenewalFromInvoice(
      invoice({ metadata: { pubkey: 'not-a-pubkey', tier: 'cook', period: 'annual' } })
    );

    expect(decision).toMatchObject({
      action: 'skip',
      reason: 'invalid-pubkey',
      value: 'not-a-pubkey'
    });
  });

  // Refused, not defaulted: guessing 12 gives away a year, guessing 1 strands an
  // annual member eleven months early.
  it('refuses an unrecognized period instead of defaulting', () => {
    const decision = planRenewalFromInvoice(
      invoice({ metadata: { pubkey: PUBKEY, tier: 'cook', period: 'weekly' } })
    );

    expect(decision).toMatchObject({
      action: 'skip',
      reason: 'invalid-period',
      value: 'weekly'
    });
  });

  it('refuses a missing period', () => {
    const decision = planRenewalFromInvoice(
      invoice({ metadata: { pubkey: PUBKEY, tier: 'cook' } })
    );

    expect(decision.action).toBe('skip');
    expect((decision as any).reason).toBe('invalid-period');
  });

  // Without an id the idempotency key is the CONSTANT
  // `stripe_renewal_undefined`, and the relay dedupes on exactly that string —
  // so the first renewal to send it wins and every later one, for any other
  // member, is declined as already-applied.
  it('refuses an invoice with no id rather than deriving a constant payment_id', () => {
    for (const id of [undefined, null, '', 123] as any[]) {
      const withoutId: any = invoice();
      withoutId.id = id;

      const decision = planRenewalFromInvoice(withoutId);

      expect(decision, String(id)).toEqual({ action: 'skip', reason: 'no-invoice-id' });
    }
  });
});

describe('renewalPaymentId', () => {
  // The relay dedupes redeliveries on payment_id, so this must depend on the
  // invoice and nothing else. A timestamp or counter here would make every
  // Stripe retry look like a new payment and add a term the member never bought.
  it('is stable across calls for the same invoice', () => {
    expect(renewalPaymentId('in_abc')).toBe(renewalPaymentId('in_abc'));
  });

  it('differs between invoices', () => {
    expect(renewalPaymentId('in_abc')).not.toBe(renewalPaymentId('in_def'));
  });

  it('is distinguishable from a first-purchase payment_id', () => {
    // Those were `{tier}_{method}_{time}` before payments were recorded.
    expect(renewalPaymentId('in_abc').startsWith('stripe_renewal_')).toBe(true);
  });
});

describe('what Pantry is told about a renewal', () => {
  for (const [shape, invoice] of Object.entries({
    current: { parent: { subscription_details: { subscription: 'sub_1', metadata: {} as object } } },
    'pre-Basil': { subscription: 'sub_1', subscription_details: { metadata: {} as object } }
  })) {
    it(`names the subscription and when it was paid (${shape} invoice)`, () => {
      const details = (invoice as any).parent?.subscription_details ?? invoice.subscription_details;
      details.metadata = { pubkey: PUBKEY, tier: 'cook', period: 'annual' };
      const plan = planRenewalFromInvoice({
        id: 'in_1',
        billing_reason: 'subscription_cycle',
        created: 1_800_000_000,
        status_transitions: { paid_at: 1_800_003_600 },
        ...invoice
      });
      expect(plan).toMatchObject({
        subscriptionId: 'sub_1',
        paidAt: new Date(1_800_003_600_000)
      });
    });
  }
});

describe('monthsForPeriod', () => {
  it('knows every period the checkout can write, and the legacy 2year', () => {
    expect(monthsForPeriod('annual')).toBe(12);
    expect(monthsForPeriod('2year')).toBe(12);
    expect(monthsForPeriod('monthly')).toBe(1);
  });
});
