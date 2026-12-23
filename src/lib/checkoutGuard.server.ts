/** Asked before a Cook+ or Pro Kitchen checkout opens: should this account pay at all? */
import { env } from '$env/dynamic/private';
import type { CheckoutNotice } from './membership/checkoutNotice';
import { founderNotice } from './membershipPayments.server';
import { getStripeInstance } from './stripeService.server';
import { findCardRenewal } from './stripeSubscriptions.server';

export type CheckoutCheck =
  | { state: 'clear' }
  | { state: 'stop'; notice: CheckoutNotice }
  /** We couldn't find out, so nobody should pay. */
  | { state: 'unknown' };

export async function membershipCheckoutNotice(
  pubkey: string,
  platform: App.Platform | undefined,
  /** Only for someone who signed as this member: it tells when their card renews. */
  opts: { cards: boolean }
): Promise<CheckoutCheck> {
  try {
    const apiSecret = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (!apiSecret) throw new Error('RELAY_API_SECRET not configured');
    const notice = await founderNotice(pubkey, apiSecret);
    if (notice) return { state: 'stop', notice };
    if (!opts.cards) return { state: 'clear' };

    const renewal = await findCardRenewal(await getStripeInstance(), pubkey);
    if (renewal.state === 'renews') {
      return { state: 'stop', notice: { kind: 'renews', date: renewal.date } };
    }
    if (renewal.state === 'failed') return { state: 'stop', notice: { kind: 'renewal-failed' } };
    return { state: 'clear' };
  } catch (error) {
    console.error('[Checkout] Could not check the account:', error);
    return { state: 'unknown' };
  }
}
