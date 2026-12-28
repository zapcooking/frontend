/** What the payment routes answer once a payment is confirmed but not a membership. */
import { json } from '@sveltejs/kit';
import type { CheckoutNotice } from './membership/checkoutNotice';
import { PaymentBelongsToAnother } from './membershipPayments.server';

function answer(status: number, error: string, notice: CheckoutNotice) {
  return json({ success: false, verified: false, error, notice }, { status });
}

export const heldAnswer = () =>
  answer(409, 'Your payment needs to be checked', { kind: 'held' });

export const endedAnswer = () =>
  answer(410, 'This payment was dealt with before', { kind: 'ended' });

/** The payment doesn't name this account. */
export const unmatchedAnswer = () =>
  answer(403, 'Pubkey does not match payment session', { kind: 'unmatched' });

/** Registering failed after the payment was confirmed. */
export function registrationFailedAnswer(error: unknown) {
  if (error instanceof PaymentBelongsToAnother) return heldAnswer();
  console.error('[Membership Payment] Registration failed:', error);
  return answer(503, 'Your payment is confirmed, but the membership was not saved yet', {
    kind: 'unconfirmed'
  });
}
