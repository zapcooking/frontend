/**
 * "Your Cook+ ends on …", from 7 days before the end, and "Your Cook+ ended on …"
 * after it, each with a Renew button. For members who pay by Lightning: nothing
 * charges them again. The words are approved, so don't change one here.
 *
 * How a member pays is private: the server only tells them, and asks for a
 * signature first. So this browser keeps it when they pay or open Settings, and
 * the notice never causes a signing pop-up. In another browser it starts once
 * they've opened Settings there.
 */
import { writable } from 'svelte/store';
import { APP_BANNER_DOCK_OWNER } from '$lib/appBanner';
import { isCheffyRoute } from '$lib/cheffyRoutes';
import { PROMO_BAR_DOCK_OWNER } from '$lib/cookPlusPromoBar';
import type { MembershipStatus } from '$lib/stores/membershipStatus';
import type { CheckoutProduct } from './lightningCheckout';
import { planPeriod, renewPath, type PlanPeriod } from './planPeriod';

/** Name under which the notice claims the bottom dock (see $lib/stores/bottomDock). */
export const RENEW_NOTICE_DOCK_OWNER = 'renew-notice';
/** Bars that give way to this one. It gives way to every other bar. */
export const BARS_BELOW_RENEW = [APP_BANNER_DOCK_OWNER, PROMO_BAR_DOCK_OWNER];

/** Signing out removes everything under this (see $lib/sessionCleanup). */
export const LIGHTNING_TERM_PREFIX = 'zapcooking_lightning_term:';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHOW_FROM_MS = 7 * DAY_MS;

/** The account signed in to this browser, in any tab. Signing out removes it first. */
const SIGNED_IN_KEY = 'nostrcooking_loggedInPublicKey';

export type Phase = 'ending' | 'ended';

/** A Cook+ membership paid by Lightning, as this browser last heard of it. */
export interface LightningTerm {
  /** ms */
  end: number;
  period: PlanPeriod;
  /** Notices they closed, for this end date. */
  closed: Phase[];
}

// ── What this browser knows ─────────────────────────────────────

/** Goes up whenever a term is saved or removed, so the notice reads it again. */
export const termChanges = writable(0);

const keyFor = (pubkey: string) => LIGHTNING_TERM_PREFIX + pubkey.toLowerCase();
const changed = () => termChanges.update((n) => n + 1);

export function readTerm(pubkey: string): LightningTerm | null {
  try {
    const term = JSON.parse(localStorage.getItem(keyFor(pubkey)) ?? 'null');
    if (!Number.isFinite(term?.end)) return null;
    return {
      end: term.end,
      period: term.period === 'monthly' ? 'monthly' : 'annual',
      closed: Array.isArray(term.closed) ? term.closed : []
    };
  } catch {
    return null;
  }
}

function writeTerm(pubkey: string, term: LightningTerm): void {
  try {
    localStorage.setItem(keyFor(pubkey), JSON.stringify(term));
  } catch {
    /* Storage blocked: no notice in this browser. */
  }
  changed();
}

function isSignedIn(pubkey: string): boolean {
  try {
    return localStorage.getItem(SIGNED_IN_KEY)?.toLowerCase() === pubkey.toLowerCase();
  } catch {
    return false;
  }
}

function saveTerm(pubkey: string, end: number, period: PlanPeriod): void {
  // The server's answer can arrive after they signed out, here or in another tab.
  if (!isSignedIn(pubkey)) return;
  const before = readTerm(pubkey);
  writeTerm(pubkey, { end, period, closed: before?.end === end ? before.closed : [] });
}

/** They pay another way now, or have nothing to renew. */
export function forgetTerm(pubkey: string): void {
  try {
    localStorage.removeItem(keyFor(pubkey));
  } catch {
    /* Storage blocked: nothing was saved. */
  }
  changed();
}

/** `end` is the date on the notice they closed. */
export function closeNotice(pubkey: string, phase: Phase, end: number): void {
  const term = readTerm(pubkey);
  // They renewed in another tab. Reading it again takes the old notice away.
  if (term?.end !== end) return changed();
  if (!term.closed.includes(phase)) {
    writeTerm(pubkey, { ...term, closed: [...term.closed, phase] });
  }
}

/** The server confirmed a Lightning payment. */
export function rememberPayment(
  paid: { pubkey: string; product: CheckoutProduct; period?: PlanPeriod },
  subscriptionEnd: unknown
): void {
  const end = Date.parse(String(subscriptionEnd));
  // Founders and Pro Kitchen aren't Cook+ to renew.
  if (paid.product !== 'cook' || Number.isNaN(end)) return forgetTerm(paid.pubkey);
  saveTerm(paid.pubkey, end, paid.period ?? 'annual');
}

/** The full answer of /api/membership/check-status, which only the member gets. */
export interface OwnRecord {
  owner?: boolean;
  isActive?: boolean;
  member?: {
    tier?: string;
    status?: string;
    payment_method?: string | null;
    subscription_start?: string;
    subscription_end?: string;
  };
}

/** Pantry's word for one that was refunded or stopped. It keeps the old end date. */
const CANCELLED = 'cancelled';
const NOT_COOK_PLUS = ['founders', 'lifetime', 'pro_kitchen'];

export function rememberOwnRecord(pubkey: string, record: OwnRecord, now = Date.now()): void {
  // Without a signature the answer says nothing about how they pay.
  if (!record.owner) return;
  const { member } = record;
  const end = Date.parse(member?.subscription_end ?? '');
  const lightning = (member?.payment_method ?? '').toLowerCase().startsWith('lightning');
  // Not active with time left counts too: there's no end to announce.
  const calledOff = member?.status === CANCELLED || (!record.isActive && end > now);
  if (!lightning || Number.isNaN(end) || calledOff || NOT_COOK_PLUS.includes(member?.tier ?? '')) {
    return forgetTerm(pubkey);
  }
  const known = readTerm(pubkey);
  const period =
    known?.end === end
      ? known.period
      : planPeriod(member?.subscription_start, member?.subscription_end ?? '');
  saveTerm(pubkey, end, period);
}

// ── What to show ────────────────────────────────────────────────

export interface RenewNotice {
  phase: Phase;
  /** ms */
  end: number;
  text: string;
  href: string;
}

const dateOf = (end: number) =>
  new Date(end).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

/**
 * The notice for this member, or null. The public status has to agree with what
 * was saved, because they may have renewed or been refunded somewhere else.
 */
export function renewNotice(
  term: LightningTerm | null,
  status: MembershipStatus | undefined,
  now: number
): RenewNotice | null {
  if (!term || !status) return null;
  const phase: Phase = now < term.end ? 'ending' : 'ended';
  if (term.end - now > SHOW_FROM_MS || term.closed.includes(phase)) return null;
  if (status.state !== (phase === 'ending' ? 'active' : 'inactive')) return null;
  if (status.status === CANCELLED) return null;
  // A later end: renewed in another browser, and maybe by card.
  if (Date.parse(status.expiresAt ?? '') > term.end) return null;
  return {
    phase,
    end: term.end,
    text:
      phase === 'ending'
        ? `Your Cook+ ends on ${dateOf(term.end)}. It won't renew by itself.`
        : `Your Cook+ ended on ${dateOf(term.end)}.`,
    href: renewPath(term.period)
  };
}

/** Whether it's worth asking for the member's public status yet. */
export function nearTheEnd(term: LightningTerm | null, now: number): boolean {
  return term !== null && term.end - now <= SHOW_FROM_MS;
}

/** The same pages as Cheffy, and not while they're paying. */
export function isRenewNoticeRoute(pathname: string): boolean {
  return isCheffyRoute(pathname) && !pathname.startsWith('/membership/');
}
