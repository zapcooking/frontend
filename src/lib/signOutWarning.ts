/**
 * Signing out deletes what hasn't been sent yet, so every sign-out button asks
 * here first. Nothing unsent: no question. Drawn by SignOutWarning.svelte.
 */
import { writable } from 'svelte/store';
import { publishQueue } from '$lib/publishQueue';

export const signOutWarning = writable<{
  count: number;
  answer: (signOut: boolean) => void;
} | null>(null);

export async function okToSignOut(): Promise<boolean> {
  let count = 0;
  try {
    count = await publishQueue.countUnsent();
  } catch (error) {
    // Being unable to read the queue must not keep anyone signed in.
    console.warn('[SignOut] Could not count unsent items:', error);
  }
  if (count === 0) return true;
  return new Promise((resolve) => {
    signOutWarning.set({
      count,
      answer(signOut) {
        signOutWarning.set(null);
        resolve(signOut);
      }
    });
  });
}
