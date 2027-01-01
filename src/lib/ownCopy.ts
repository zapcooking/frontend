/**
 * The sender's own copy of a private message (NIP-17). It's made after the message
 * is delivered, so the sender isn't kept waiting for it, and it may be tried again.
 *
 * Nothing here can send the message itself: a copy is only ever addressed to the
 * person who wrote it.
 */
import { get, readonly, writable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';

type Copy = { state: 'failed' | 'saving'; save: () => Promise<void> };

/** Only copies that failed at least once, by message id. */
const copies = writable<Map<string, Copy>>(new Map());
export const unsavedCopies = readonly(copies);

/** The copies take turns: some extensions can only answer one request at a time. */
let last: Promise<void> = Promise.resolve();

let account = get(userPublickey) || '';
userPublickey.subscribe((pubkey) => {
  if ((pubkey || '') === account) return;
  account = pubkey || '';
  copies.set(new Map());
});

function put(id: string, copy: Copy | null): void {
  copies.update((all) => {
    const next = new Map(all);
    if (copy) next.set(id, copy);
    else next.delete(id);
    return next;
  });
}

/** Save the copy of message `id`, which `sender` has sent. Never throws. */
export function saveOwnCopy(id: string, sender: string, save: () => Promise<void>): Promise<void> {
  const attempt = last.then(save).then(
    () => put(id, null),
    (e) => {
      console.warn("[NIP-17] The sender's own copy wasn't saved:", e);
      if (sender === account) put(id, { state: 'failed', save });
    }
  );
  last = attempt;
  return attempt;
}

/** Try a failed copy again. Does nothing while that's already happening. */
export function retryOwnCopy(id: string): void {
  const copy = get(copies).get(id);
  if (copy?.state !== 'failed') return;
  put(id, { ...copy, state: 'saving' });
  void saveOwnCopy(id, account, copy.save);
}

/** Resolves when no copy is being saved, or after `ms`. */
export function ownCopiesDone(ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    last,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    })
  ]).finally(() => clearTimeout(timer));
}
