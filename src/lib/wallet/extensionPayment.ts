/**
 * A payment the browser extension was asked to send from the wallet screen. The app keeps
 * no history for that wallet, so without this, closing the wallet meanwhile would hide it,
 * and it could be sent again.
 */
import { writable } from 'svelte/store';
import { onAccountDataReset } from '$lib/sessionCleanup';

export interface ExtensionPayment {
  /** "1,000 sats to cook@example.com", or what is known of it. */
  what: string;
  /** `unclear`: no answer, or one that doesn't say whether it was paid. */
  state: 'waiting' | 'unclear';
}

export const extensionPayment = writable<ExtensionPayment | null>(null);
onAccountDataReset(() => extensionPayment.set(null));

/** Call what it returns with whether the result was unclear. */
export function trackExtensionPayment(what: string): (unclear: boolean) => void {
  const payment: ExtensionPayment = { what, state: 'waiting' };
  extensionPayment.set(payment);
  return (unclear) =>
    // Not over a later payment's, nor the next account's.
    extensionPayment.update((now) => (now !== payment ? now : unclear ? { what, state: 'unclear' } : null));
}
