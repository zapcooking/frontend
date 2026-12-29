/**
 * Registers a Founders seat with Pantry. Shared by both payment routes
 * (genesis/complete-payment and genesis/verify-lightning-payment), which check
 * the payment first.
 *
 * Pantry adds `subscription_months` to whatever the member already has, so a
 * lasting seat has to be bought in months. It saves the payment, the time and
 * the seat together, once per payment.
 */

import { FIXED_FOUNDERS, fixedFounderNumber } from './fixedFounders.server';
import { currentName, sendPayment, type Payment } from './membershipPayments.server';
import { pantryUrl } from './pantry.server';

/** What our card checkout writes in the Stripe session, and the only tier a Founders payment may have. */
export const GENESIS_CHECKOUT_TIER = 'genesis_founder';

const FOUNDER_SEATS = 21;
/** Founder access runs through December of this year. */
const ACCESS_YEAR = 2099;
const PAGE_SIZE = 1000;

export interface ListedMember {
  pubkey: string;
  status: string;
  subscription_start?: string | null;
  subscription_end: string;
  payment_id: string | null;
  payment_method?: string | null;
}

export type FounderRegistration =
  | {
      outcome: 'registered' | 'already-founder';
      founderNumber: number | null;
      name: string | null;
      canChooseName: boolean;
    }
  /** Paid, but there is no seat to show for it. A person has to look. */
  | { outcome: 'held' }
  /** It was held, and a person has dealt with it. */
  | { outcome: 'handled' };

/** Every member. Pantry lists 100 at a time unless asked for more, newest first, which hides early Founders. */
export async function listAllMembers(apiSecret: string): Promise<ListedMember[]> {
  const all: ListedMember[] = [];
  for (;;) {
    const res = await fetch(pantryUrl(`/api/members?limit=${PAGE_SIZE}&offset=${all.length}`), {
      headers: { Authorization: `Bearer ${apiSecret}` }
    });
    if (!res.ok) throw new Error(`Failed to fetch members: ${res.status}`);
    const { members, total } = await res.json();
    // Guessing from part of the list could hand out a number that is taken.
    if (!Array.isArray(members) || typeof total !== 'number') {
      throw new Error('Unexpected member list');
    }
    all.push(...members);
    if (all.length >= total) return all;
    if (members.length === 0) throw new Error('Incomplete member list');
  }
}

/** The seat number of a current Founder, or undefined if this isn't one. Null: a Founder without a number. */
function founderNumberOf(member: Pick<ListedMember, 'status' | 'payment_id'>): number | null | undefined {
  if (member.status === 'cancelled') return undefined;
  const id = member.payment_id?.toLowerCase() ?? '';
  if (!id.startsWith('genesis_') && !id.startsWith('founder')) return undefined;
  if (id === 'founder') return 1;
  const digits = id.match(/(\d+)$/);
  return digits ? parseInt(digits[1], 10) : null;
}

/** Months from where the member's access ends now (or from today) to December of ACCESS_YEAR. */
function monthsToAccessEnd(currentEnd: string | undefined): number {
  const now = new Date();
  const end = currentEnd ? new Date(currentEnd) : now;
  const from = end > now ? end : now;
  const months = (ACCESS_YEAR - from.getUTCFullYear()) * 12 + (11 - from.getUTCMonth());
  return Math.max(1, months); // Pantry refuses fewer than 1.
}

/** Throws if it should be tried again. */
export async function registerFounder(params: {
  pubkey: string;
  payment: Payment;
  apiSecret: string;
}): Promise<FounderRegistration> {
  const { payment, apiSecret } = params;
  const pubkey = params.pubkey.toLowerCase(); // Pantry's match is case-sensitive.

  const members = await listAllMembers(apiSecret);
  const current = members.find((m) => m.pubkey === pubkey);
  const isFounder = current && founderNumberOf(current) !== undefined;
  const fixedNumber = fixedFounderNumber(pubkey);

  // The first numbers belong to fixed accounts even when Pantry has no Founder
  // record for them, so anyone else's starts after those.
  const highestTaken = Math.max(
    FIXED_FOUNDERS.length,
    ...members.map((m) => founderNumberOf(m) ?? 0)
  );
  const founderNumber = fixedNumber ?? highestTaken + 1;
  // Sent even when they have a seat or none are left: Pantry knows whether this
  // payment already got one, and otherwise puts it on Seth's list.
  const seat = isFounder
    ? { founder_id: current.payment_id }
    : founderNumber > FOUNDER_SEATS
      ? { hold: 'sold_out' }
      : { founder_id: `genesis_${founderNumber}` };

  const result = await sendPayment(
    pubkey,
    payment,
    {
      product: 'founder',
      subscription_months: monthsToAccessEnd(current?.subscription_end),
      ...seat
    },
    apiSecret
  );
  if (result.outcome === 'check_subscriptions') throw new Error('Unexpected answer from Pantry');
  if (result.outcome === 'held' && result.handled) return { outcome: 'handled' };
  // A payment whose seat was cancelled since then must not look like a seat.
  if (result.outcome === 'held' || result.founder !== 'current' || !result.member) {
    return { outcome: 'held' };
  }
  const end = new Date(result.member.subscription_end);
  if (result.outcome === 'applied' && !(end.getUTCFullYear() >= ACCESS_YEAR)) {
    throw new Error(`Founder access was not added: ends ${result.member.subscription_end}`);
  }

  return {
    outcome: result.outcome === 'applied' && !result.repeated ? 'registered' : 'already-founder',
    founderNumber: fixedNumber ?? founderNumberOf(result.member) ?? null,
    ...(await currentName(pubkey, result.ever_had_name, apiSecret))
  };
}
