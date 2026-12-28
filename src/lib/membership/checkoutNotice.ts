/**
 * Why a checkout or a confirmation stopped, when the member has to do something
 * other than pay. The server sends one of these as `notice`, and
 * CheckoutNotice.svelte has the words.
 */
export type CheckoutNotice =
  /** Their card renews by itself on this date (ISO). */
  | { kind: 'renews'; date: string }
  /** Their card's renewal failed, and Stripe may charge it again. */
  | { kind: 'renewal-failed' }
  | { kind: 'founder' }
  /** Support has to look at the account before it can buy. */
  | { kind: 'contact' }
  /** Paid, but nothing was added: a person has to check the payment. */
  | { kind: 'held' }
  /** Paid, but the payment doesn't name this account: support has to match it. */
  | { kind: 'unmatched' }
  /** Paid, but we couldn't save the membership. Asking again is safe. */
  | { kind: 'unconfirmed' }
  /**
   * Nothing is left to do about this payment: its membership is over, or a
   * person has handled it. It has no words: the page forgets the payment.
   */
  | { kind: 'ended' };

const KINDS = [
  'renews',
  'renewal-failed',
  'founder',
  'contact',
  'held',
  'unmatched',
  'unconfirmed',
  'ended'
];

/** The notice in a server's answer, if it has one. */
export function noticeFrom(body: unknown): CheckoutNotice | null {
  const notice = (body as { notice?: CheckoutNotice } | null)?.notice;
  if (!notice || !KINDS.includes(notice.kind)) return null;
  if (notice.kind === 'renews' && isNaN(Date.parse(notice.date))) return null;
  return notice;
}

/** A request that ended in a notice instead of a checkout. */
export class CheckoutStopped extends Error {
  constructor(public notice: CheckoutNotice) {
    super(`Checkout stopped: ${notice.kind}`);
  }
}

/** We couldn't check the account. It says nothing about a payment: there wasn't one. */
export const TRY_AGAIN = "Checkout isn't available right now. Please try again.";
/** For a Pro Kitchen checkout that was already open when it closed. */
export const PRO_KITCHEN_CLOSED =
  'Pro Kitchen is no longer for sale. Reload this page to see our memberships.';
export const SIGN_AGAIN =
  "We couldn't confirm this is your account. Sign in again or approve the request, then try again.";
