/**
 * What Stripe knows about a member's card subscriptions, and whether a card
 * payment was refunded.
 */
import type Stripe from 'stripe';

export type CardRenewal =
  | { state: 'none' }
  | { state: 'renews'; date: string }
  /** The last charge failed. Stripe may try the card again. */
  | { state: 'failed' };

/** Can this subscription still charge the card? */
export function willCharge(sub: Stripe.Subscription): boolean {
  // A failed charge can still go through after renewal was turned off.
  if (sub.status === 'past_due') return true;
  if (sub.cancel_at_period_end || sub.cancel_at) return false;
  return ['active', 'trialing', 'unpaid'].includes(sub.status);
}

export function renewalOf(sub: Stripe.Subscription): CardRenewal {
  if (!willCharge(sub)) return { state: 'none' };
  if (sub.status === 'past_due' || sub.status === 'unpaid') return { state: 'failed' };
  const end = sub.items?.data[0]?.current_period_end;
  if (!end) throw new Error('Stripe subscription has no renewal date');
  return { state: 'renews', date: new Date(end * 1000).toISOString() };
}

/**
 * Every subscription stamped with this pubkey. Stripe's search runs about a
 * minute behind, and can't find subscriptions from before the pubkey was saved
 * on them (July 2026).
 */
export async function findSubscriptions(
  stripe: Stripe,
  pubkey: string
): Promise<Stripe.Subscription[]> {
  const found = await stripe.subscriptions.search({
    query: `metadata['pubkey']:'${pubkey}'`,
    limit: 100
  });
  return found.data;
}

/** Will any of this member's subscriptions charge their card again? */
export async function findCardRenewal(stripe: Stripe, pubkey: string): Promise<CardRenewal> {
  const renewals = (await findSubscriptions(stripe, pubkey)).map(renewalOf);
  return (
    renewals.find((r) => r.state === 'renews') ??
    renewals.find((r) => r.state === 'failed') ?? { state: 'none' }
  );
}

/** Asked directly, so there is no search delay. */
export async function subscriptionRenews(stripe: Stripe, id: string): Promise<boolean> {
  try {
    return willCharge(await stripe.subscriptions.retrieve(id));
  } catch (error) {
    if ((error as { code?: string })?.code === 'resource_missing') return false;
    throw error;
  }
}

const fullyRefunded = (intent: string | Stripe.PaymentIntent | null | undefined): boolean => {
  const charge = typeof intent === 'object' ? intent?.latest_charge : null;
  return typeof charge === 'object' && charge?.refunded === true;
};

/** Was everything paid on this invoice given back? Stripe still calls it paid. */
export async function invoiceWasRefunded(
  stripe: Stripe,
  invoice: string | { id?: string } | null | undefined
): Promise<boolean> {
  const id = typeof invoice === 'string' ? invoice : invoice?.id;
  if (!id) return false;
  const payments = await stripe.invoicePayments.list({
    invoice: id,
    status: 'paid',
    expand: ['data.payment.payment_intent.latest_charge']
  });
  return (
    payments.data.length > 0 && payments.data.every((p) => fullyRefunded(p.payment.payment_intent))
  );
}
