import { get } from 'svelte/store';
import { getActiveWallet, walletBalance } from './walletStore';
import { ensurePaymentWalletReady, isWalletReady, refreshBalance } from './walletManager';

export type PaymentPreflight = 'ready' | 'no-wallet' | 'insufficient' | 'cancelled';

/**
 * Connect the member's own wallet if needed, and check it can cover the amount.
 *
 * The balance check is best-effort: it only blocks when the balance is known.
 * Some WebLN extensions don't report one, and then the wallet decides.
 *
 * @param stillWanted Asked after each wait. Connecting can take many seconds,
 * and a payment the member has since closed must not go out.
 */
export async function preflightPayment(
  amountSats: number,
  stillWanted: () => boolean
): Promise<PaymentPreflight> {
  if (!getActiveWallet()) return 'no-wallet';

  const wasReady = isWalletReady();
  const ready = await ensurePaymentWalletReady();
  if (!stillWanted()) return 'cancelled';
  if (!ready) return 'no-wallet';

  let balance = get(walletBalance);
  // Until a wallet connects, the balance is the one saved last time. Sync it:
  // a Spark wallet can report an old balance, or 0, until then.
  if (!wasReady || balance === null) {
    balance = await refreshBalance(!wasReady).catch(() => null);
    if (!stillWanted()) return 'cancelled';
  }
  return balance !== null && balance < amountSats ? 'insufficient' : 'ready';
}
