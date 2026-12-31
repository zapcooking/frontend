/** After a one-tap zap that didn't succeed: may it still be paid? */
import type { OneTapZapResult } from '$lib/oneTapZap';
import { showToast } from '$lib/toast';
import { PENDING_MESSAGE } from '$lib/wallet/paymentOutcome';

/**
 * Says so and returns true when the zap may still go through. Never offer another way to
 * pay then: opening the zap window would let the same zap be paid twice.
 */
export function zapMayStillGoThrough(result: Pick<OneTapZapResult, 'status'>): boolean {
  if (result.status !== 'pending') return false;
  showToast('info', `${PENDING_MESSAGE}.`, 8000);
  return true;
}
