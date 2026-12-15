/**
 * A Cheffy message the cook sent while their stored session was still being
 * restored, when that restore then signed them out (issue #1066), for
 * example a saved extension login with the extension missing. It was never
 * sent, so it is held here and put back in the composer when the same
 * account signs in. Another account never gets it.
 *
 * In memory only (never written to storage); a reload drops it. Nothing is
 * remembered from it until the cook sends it again.
 *
 * Only the composer it was typed in gets it back: the /cheffy page and the
 * Cheffy messenger keep separate drafts, and the messenger's store notices
 * a sign-in first, even while it is closed.
 */
import { writable, type Readable } from 'svelte/store';

/** Where the message was typed. */
export type CheffyComposer = 'page' | 'messenger';

let held: { account: string; text: string; composer: CheffyComposer } | null = null;
const flag = writable(false);

/** True while a message is held for an account that isn't signed in. */
export const hasHeldCheffyMessage: Readable<boolean> = { subscribe: flag.subscribe };

function norm(pk: string | null | undefined): string {
  return String(pk ?? '')
    .trim()
    .toLowerCase();
}

export function holdUnsentCheffyMessage(
  account: string,
  text: string,
  composer: CheffyComposer
): void {
  if (!norm(account) || !text.trim()) return;
  held = { account: norm(account), text, composer };
  flag.set(true);
}

/**
 * Call when an account is active. Returns the held text when it was typed
 * by that same account in this composer (and lets go of it). Another
 * account drops it and gets null; the other composer leaves it held.
 */
export function takeHeldCheffyMessage(
  account: string | null | undefined,
  composer: CheffyComposer
): string | null {
  const pk = norm(account);
  if (!held || !pk) return null;
  if (held.account === pk && held.composer !== composer) return null;
  const text = held.account === pk ? held.text : null;
  held = null;
  flag.set(false);
  return text;
}
