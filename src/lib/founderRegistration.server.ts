/**
 * Registers a Founders seat with Pantry. Shared by both payment routes
 * (genesis/complete-payment and genesis/verify-lightning-payment), which check
 * the payment first.
 *
 * Pantry ignores the `subscription_end` a caller sends: access ends
 * `subscription_months` after whatever the member already has. So a lasting
 * seat has to be bought in months.
 *
 * Pantry's renew call adds the time and the Founder number in one step, once per
 * `payment_id`, and makes a cancelled or expired member active again. So a
 * reload, or two checks of one payment at the same moment, can't add a second
 * term; and if it fails, nothing has changed and trying again finishes it. It
 * needs a record to renew, so someone new gets one first, with no time on it.
 */

import { FIXED_FOUNDERS, fixedFounderNumber } from './fixedFounders.server';
import { renewMember } from './memberRegistration.server';

/** What our card checkout writes in the Stripe session, and the only tier a Founders payment may have. */
export const GENESIS_CHECKOUT_TIER = 'genesis_founder';

const MEMBERS_URL = 'https://pantry.zap.cooking/api/members';
const FOUNDER_SEATS = 21;
/** Founder access runs through December of this year. */
const ACCESS_YEAR = 2099;
const PAGE_SIZE = 1000;

interface ListedMember {
  pubkey: string;
  status: string;
  subscription_end: string;
  payment_id: string | null;
}

export type FounderRegistration =
  | { outcome: 'registered' | 'already-founder'; founderNumber: number | null }
  | { outcome: 'sold-out' };

/** Every member. Pantry lists 100 at a time unless asked for more, newest first, which hides early Founders. */
async function listAllMembers(apiSecret: string): Promise<ListedMember[]> {
  const all: ListedMember[] = [];
  for (;;) {
    const res = await fetch(`${MEMBERS_URL}?limit=${PAGE_SIZE}&offset=${all.length}`, {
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
function founderNumberOf(member: ListedMember): number | null | undefined {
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

export async function registerFounder(params: {
  pubkey: string;
  paymentMethod: 'stripe' | 'lightning_strike';
  apiSecret: string;
}): Promise<FounderRegistration> {
  const { paymentMethod, apiSecret } = params;
  const pubkey = params.pubkey.toLowerCase(); // Pantry's match is case-sensitive.

  const members = await listAllMembers(apiSecret);
  const current = members.find((m) => m.pubkey === pubkey);
  const currentNumber = current && founderNumberOf(current);
  const fixedNumber = fixedFounderNumber(pubkey);
  if (currentNumber !== undefined) {
    return { outcome: 'already-founder', founderNumber: fixedNumber ?? currentNumber };
  }

  // The first numbers belong to fixed accounts even when Pantry has no Founder
  // record for them, so anyone else's starts after those.
  const highestTaken = Math.max(
    FIXED_FOUNDERS.length,
    ...members.map((m) => founderNumberOf(m) ?? 0)
  );
  const founderNumber = fixedNumber ?? highestTaken + 1;
  if (founderNumber > FOUNDER_SEATS) return { outcome: 'sold-out' };

  if (!current) {
    // The answer isn't needed. Pantry refuses to add a member twice, which is fine
    // when another check of this payment got there first, and the renewal below
    // fails by itself if there is no record.
    await fetch(MEMBERS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pubkey,
        subscription_months: 0,
        tier: 'standard',
        payment_method: paymentMethod
      })
    });
  }

  // A cancelled Founder can get their old number back. Pantry would take the same
  // ID for a payment it has already applied, so write the number another way:
  // every reader takes 07 as 7.
  const usualId = `genesis_${founderNumber}`;
  const paymentId = current?.payment_id === usualId ? `genesis_0${founderNumber}` : usualId;

  const result = await renewMember({
    pubkey,
    subscriptionMonths: monthsToAccessEnd(current?.subscription_end),
    paymentId,
    apiSecret
  });
  if (result.notFound) throw new Error('Member record missing after it was added');
  // "Already applied" doesn't prove the access is there. The end date does.
  const end = result.subscriptionEnd ? new Date(result.subscriptionEnd) : null;
  if (!end || !(end.getUTCFullYear() >= ACCESS_YEAR)) {
    throw new Error(`Founder access was not added: ends ${result.subscriptionEnd}`);
  }

  return { outcome: 'registered', founderNumber };
}
