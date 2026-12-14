/**
 * Hand-off from Cheffy to the Meal Planner for a keto dinner draft.
 *
 * In memory only: the cook's ask (one-time values from their message) is
 * held here while the app navigates to the planner, then taken once. It is
 * never put in the URL, stored, or sent anywhere, so the dietary request
 * doesn't end up in history entries, logs or analytics.
 */

import { derived, get, writable, type Readable } from 'svelte/store';
import type { KetoDinnerAsk } from '$lib/mealplan/ketoDraft/request';

const pending = writable<KetoDinnerAsk | null>(null);

/** True while an ask is waiting for the planner (the planner may already be open). */
export const ketoDraftPending: Readable<boolean> = derived(pending, ($p) => $p !== null);

export function handOffKetoDraft(ask: KetoDinnerAsk): void {
  pending.set({ ...ask });
}

/** The pending ask, once. Null when there is none. */
export function takeKetoDraftHandoff(): KetoDinnerAsk | null {
  const ask = get(pending);
  pending.set(null);
  return ask;
}
