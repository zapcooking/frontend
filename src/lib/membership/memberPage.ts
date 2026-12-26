/**
 * What the Membership page shows, and what it calls a member's plan.
 * Kept out of the components so it can be tested.
 */
import { isZapCookingAddress } from '$lib/zapCookingAddress';
import type { ProfileState } from '$lib/profileStore';
import type { MembershipStatus } from '$lib/stores/membershipStatus';

export type MembershipView = 'sales' | 'checking' | 'unknown' | 'member';

/**
 * Signed out or not a member: the sales page. Anyone we haven't got an answer
 * for is never shown it, because they may have paid.
 */
export function membershipView(state: {
  pubkey: string;
  status: MembershipStatus | undefined;
  /** "Try again" was pressed and hasn't answered. */
  retrying: boolean;
  /** The check has taken too long. */
  waitedOut: boolean;
}): MembershipView {
  const { pubkey, status, retrying, waitedOut } = state;
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return 'sales';
  if (status?.active) return 'member';
  const unknown = !status || status.state === 'unknown' || status.unresolved === true;
  if (!unknown) return 'sales';
  if (waitedOut) return 'unknown';
  return !status || retrying ? 'checking' : 'unknown';
}

const LIFETIME_YEARS = 8;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export interface MemberPlan {
  /** Null for the Lifetime plan, whose name and length are the same word. */
  name: string | null;
  heading: string;
  /** "Active until Jan 23, 2027", "Active" or "Lifetime". */
  length: string;
  lifetime: boolean;
}

/**
 * Checkout doesn't tell the Pantry which plan was bought, so an active member
 * who isn't marked Founders, Pro Kitchen or Lifetime is on Cook+.
 */
export function memberPlan(
  status: Pick<MembershipStatus, 'tier' | 'expiresAt'>,
  now = Date.now(),
  locale?: string
): MemberPlan {
  const ends = status.expiresAt ? new Date(status.expiresAt) : null;
  const end = ends && !Number.isNaN(ends.getTime()) ? ends : null;
  const lifetime =
    status.tier === 'founders' ||
    status.tier === 'lifetime' ||
    (end !== null && end.getTime() - now >= LIFETIME_YEARS * YEAR_MS);
  const date = end?.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
  const length = lifetime ? 'Lifetime' : date ? `Active until ${date}` : 'Active';
  switch (status.tier) {
    case 'founders':
      return {
        name: 'Founders Club',
        heading: 'Welcome to your Founders Club kitchen',
        length,
        lifetime
      };
    case 'lifetime':
      return { name: null, heading: 'Welcome to your kitchen', length, lifetime };
    case 'pro_kitchen':
      return { name: 'Pro Kitchen', heading: 'Welcome to your Pro Kitchen', length, lifetime };
    default:
      return { name: 'Cook+', heading: 'Welcome to your Cook+ kitchen', length, lifetime };
  }
}

/**
 * Whether to offer to put their name on their profile. Not when it shows an address from another
 * site, which they chose, or when we don't know what it shows.
 */
export function nameCanGoOnProfile(state: ProfileState, address: string): boolean {
  if (state.status === 'missing') return true;
  if (state.status !== 'found') return false;
  const shown = (state.profile.nip05 ?? '').trim().toLowerCase();
  return !shown || (isZapCookingAddress(shown) && shown !== address);
}
