import { get } from 'svelte/store';
import { browser } from '$app/environment';
import { goto } from '$app/navigation';
import { userPublickey } from '$lib/nostr';
import { lightningService } from '$lib/lightningService';
import { getActiveWallet, type Wallet } from '$lib/wallet/walletStore';
import {
  ensurePaymentWalletReady,
  sendPayment,
  walletAvailability
} from '$lib/wallet/walletManager';
import {
  createLightningCheckout,
  type CheckoutProduct,
  type LightningCheckout,
  type PaymentAttempt
} from './lightningCheckout';

/**
 * NWC (3) and Spark (4) wallets pay inside the app. A browser-extension wallet
 * (1) pays through the payment window, which talks to it itself.
 */
export function isInAppWallet(wallet: Wallet | null): boolean {
  return wallet?.kind === 3 || wallet?.kind === 4;
}

/** The Lightning checkout, connected to this app's wallet and payment window. */
export function appLightningCheckout(
  product: CheckoutProduct,
  onInvoice: (attempt: PaymentAttempt) => void
): LightningCheckout {
  let storage: Storage | undefined;
  try {
    storage = browser ? window.localStorage : undefined;
  } catch {
    // Storage blocked: the checkout remembers the invoice until the tab closes.
  }
  return createLightningCheckout(product, {
    fetch: (...args) => fetch(...args),
    currentPubkey: () => get(userPublickey),
    wallet: {
      canPay: () => isInAppWallet(getActiveWallet()) && walletAvailability() !== 'none',
      connect: ensurePaymentWalletReady,
      pay: sendPayment
    },
    openPaymentWindow: (params) => lightningService.launchPayment(params),
    onConfirmed: (url) => void goto(url),
    onInvoice,
    storage,
    locks: browser ? navigator.locks : undefined
  });
}
