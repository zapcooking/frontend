/** Taste Test's switch, and whether this browser has closed the Cook+ offer. */
import { browser } from '$app/environment';
import { writable, type Readable } from 'svelte/store';

/** Set by the root layout: PUBLIC_TASTE_TEST_ENABLED must be exactly 'true'. Off by default. */
export const tasteTestFlag = writable(false);

export const OFFER_CLOSED_KEY = 'zapcooking:taste-test-offer-closed';

function wasClosed(): boolean {
  if (!browser) return false;
  try {
    return localStorage.getItem(OFFER_CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}

const closed = writable(wasClosed());
export const offerClosed: Readable<boolean> = { subscribe: closed.subscribe };

/** "Not now": for good in this browser, or until a reload when it can't store anything. */
export function closeOffer(): void {
  closed.set(true);
  try {
    localStorage.setItem(OFFER_CLOSED_KEY, '1');
  } catch {
    // Storage is blocked.
  }
}
