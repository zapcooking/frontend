/**
 * Registering a membership payment with Pantry.
 *
 * Pantry counts each payment once by its Stripe or Strike id, in one
 * transaction, so the confirmation page and the webhook can both send the same
 * payment, at the same moment or days apart. Anything that fails here has
 * changed nothing and can be sent again.
 */
import type Stripe from 'stripe';
import type { InvoiceMetadata } from './invoiceMetadataStore.server';
import { fixedFounderNumber } from './fixedFounders.server';
import { lookupMember } from './membershipApi.server';
import type { CheckoutNotice } from './membership/checkoutNotice';
import { autoClaimNip05 } from './memberRegistration.server';
import { pantryUrl } from './pantry.server';
import { monthsForPeriod } from './stripeRenewal';
import { invoiceWasRefunded, subscriptionRenews } from './stripeSubscriptions.server';

/**
 * Payments from before this were registered without their id, so Pantry
 * compares their dates with the member's end date before adding time.
 *
 * It must be at least a day after this code goes live. Earlier is wrong: a
 * payment the old code had already counted would count again. If the merge
 * slips, move it first.
 */
export const PAYMENTS_RECORDED_SINCE = new Date('2026-12-29T00:00:00Z');

const TIMEOUT_MS = 10_000;

export interface Payment {
  /** Stripe's session or `stripe_renewal_<invoice>`, or Strike's receive request. */
  id: string;
  paidAt: Date;
  method: 'stripe' | 'lightning_strike';
}

export interface PantryPayment {
  outcome: 'applied' | 'no_change' | 'held';
  reason: string | null;
  /** This payment was already registered, and this is what happened then. */
  repeated: boolean;
  /** It was held, and a person has refunded it or added the time since. */
  handled?: boolean;
  founder: 'current' | 'cancelled' | 'none';
  member: { status: string; subscription_end: string; payment_id: string | null } | null;
  ever_had_name: boolean;
}

type PantryAnswer = PantryPayment | { outcome: 'check_subscriptions'; subscriptions: string[] };

/** The payment id is already registered to someone else. */
export class PaymentBelongsToAnother extends Error {}

/** Send one payment to Pantry. Throws unless Pantry clearly said what it did. */
export async function sendPayment(
  pubkey: string,
  payment: Payment,
  details: Record<string, unknown>,
  apiSecret: string
): Promise<PantryAnswer> {
  const res = await fetch(pantryUrl(`/api/members/${pubkey}/payments`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      payment_id: payment.id,
      payment_method: payment.method,
      paid_at: payment.paidAt.toISOString(),
      older: payment.paidAt < PAYMENTS_RECORDED_SINCE,
      ...details
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (res.status === 409) throw new PaymentBelongsToAnother();
  // A 404 is a Pantry without this route. Registering the old way would count
  // the payment again later, so it waits like any other failure.
  if (!res.ok) throw new Error(`Pantry did not register the payment: ${res.status}`);
  const answer = await res.json();
  if (!['applied', 'no_change', 'held', 'check_subscriptions'].includes(answer?.outcome)) {
    throw new Error('Unexpected answer from Pantry');
  }
  return answer;
}

export type CookPayment = Payment & {
  pubkey: string;
  tier: 'cook' | 'pro';
  period: string;
  subscriptionId?: string;
  /** An automatic renewal of a card subscription. */
  renewal?: boolean;
};

export type Registration =
  | {
      status: 'active';
      subscriptionEnd: string;
      name: string | null;
      /** They have no name, so the page may offer one. */
      canChooseName: boolean;
    }
  /** Nothing was added, and it's on Seth's list. */
  | { status: 'held' }
  /** It was held, and a person has dealt with it since. */
  | { status: 'handled' }
  /** Counted before, and that membership is over. */
  | { status: 'ended' };

/** Register a Cook+ or Pro Kitchen payment. Throws if it should be tried again. */
export async function registerCookPayment(
  payment: CookPayment,
  apiSecret: string,
  stripe?: Stripe
): Promise<Registration> {
  const { subscriptionId } = payment;
  const pubkey = payment.pubkey.toLowerCase(); // Pantry's match is case-sensitive.
  const details: Record<string, unknown> = {
    product: 'cook',
    subscription_months: monthsForPeriod(payment.period),
    subscription_id: subscriptionId,
    renewal: payment.renewal
  };
  // Pantry may have no Founder record for these accounts, so it can't tell.
  if (fixedFounderNumber(pubkey) && payment.paidAt >= PAYMENTS_RECORDED_SINCE) {
    details.hold = 'fixed_founder';
  }

  let result = await sendPayment(pubkey, payment, details, apiSecret);
  // They also paid with another subscription. If it still renews, this is a
  // second one, bought in two tabs, and it has to be refunded instead.
  const checked: string[] = [];
  for (let round = 0; result.outcome === 'check_subscriptions'; round++) {
    if (!stripe || round === 3) throw new Error('Could not check the other subscriptions');
    for (const id of result.subscriptions) {
      if (await subscriptionRenews(stripe, id)) details.hold = 'second_subscription';
      checked.push(id);
    }
    details.checked_subscriptions = checked;
    result = await sendPayment(pubkey, payment, details, apiSecret);
  }

  if (result.outcome === 'held') return { status: result.handled ? 'handled' : 'held' };
  const { member } = result;
  if (!member) throw new Error('Pantry registered the payment without a member');
  if (!isActive(member)) return { status: 'ended' };

  // Only the call that added the time may claim a name. Claiming replaces the
  // name a member has, and the page and the webhook arrive together.
  const first = result.outcome === 'applied' && !result.repeated && !payment.renewal;
  if (first && !result.ever_had_name) {
    const { nip05Username } = await autoClaimNip05({ pubkey, tier: payment.tier, apiSecret });
    return {
      status: 'active',
      subscriptionEnd: member.subscription_end,
      name: nip05Username,
      canChooseName: !nip05Username
    };
  }
  return {
    status: 'active',
    subscriptionEnd: member.subscription_end,
    ...(await currentName(pubkey, result.ever_had_name, apiSecret))
  };
}

function isActive(member: { status: string; subscription_end: string }): boolean {
  return (
    ['active', 'grace'].includes(member.status) && new Date(member.subscription_end) > new Date()
  );
}

/** The member's zap.cooking name. If we can't tell, don't offer one: it would replace it. */
export async function currentName(
  pubkey: string,
  everHadName: boolean,
  apiSecret: string
): Promise<{ name: string | null; canChooseName: boolean }> {
  if (!everHadName) return { name: null, canChooseName: true };
  try {
    const res = await fetch(pantryUrl(`/api/nip05/${pubkey}`), {
      headers: { Authorization: `Bearer ${apiSecret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.status === 404) return { name: null, canChooseName: true };
    if (res.ok) return { name: (await res.json()).username ?? null, canChooseName: false };
  } catch {
    // The membership is fine without it.
  }
  return { name: null, canChooseName: false };
}

/** A paid membership session from our card checkout, or why it can't be one. */
export function cookPaymentFromSession(
  session: Stripe.Checkout.Session
): { payment: Omit<CookPayment, 'pubkey'> & { pubkey?: string } } | { error: string } {
  const { tier, period, pubkey } = session.metadata ?? {};
  if (tier !== 'cook' && tier !== 'pro') return { error: 'Invalid tier in payment metadata' };
  // '2year' is from before monthly plans. It counts as a year, as it always has.
  if (!['annual', '2year', 'monthly'].includes(period ?? '')) {
    return { error: 'Invalid period in payment metadata' };
  }
  const { subscription } = session;
  return {
    payment: {
      id: session.id,
      paidAt: new Date(session.created * 1000),
      method: 'stripe',
      tier,
      period: period!,
      pubkey,
      subscriptionId:
        (typeof subscription === 'string' ? subscription : subscription?.id) ?? undefined
    }
  };
}

export function sessionWasRefunded(
  stripe: Stripe,
  session: Stripe.Checkout.Session
): Promise<boolean> {
  return invoiceWasRefunded(stripe, session.invoice);
}

export function cookPaymentFromInvoice(metadata: InvoiceMetadata): CookPayment {
  return {
    id: metadata.receiveRequestId,
    paidAt: new Date(metadata.createdAt),
    method: 'lightning_strike',
    pubkey: metadata.pubkey,
    tier: metadata.tier,
    period: metadata.period
  };
}

/**
 * Why this account can't buy Cook+, or null if it can. Throws if Pantry can't
 * say: then nobody should be asked to pay either.
 */
export async function founderNotice(
  pubkey: string,
  apiSecret: string
): Promise<CheckoutNotice | null> {
  if (fixedFounderNumber(pubkey)) return { kind: 'founder' };
  const result = await lookupMember(pubkey, apiSecret);
  if (!result.found) return null;
  if (!result.member.founder) throw new Error('This Pantry cannot register payments yet');
  if (result.member.founder === 'current') return { kind: 'founder' };
  // Cook+ would make their old seat active again, for the price of a month.
  if (result.member.founder === 'cancelled') return { kind: 'contact' };
  return null;
}
