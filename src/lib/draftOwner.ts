/**
 * Whose drafts are open on this page: the signed-in account, or '' for nobody.
 *
 * It changes just after `userPublickey`, so an open editor can first save what's
 * in it for the account that wrote it.
 */
import { get, readonly, writable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';

const owner = writable(get(userPublickey) || '');
export const draftOwner = readonly(owner);

const leaving = new Set<() => void>();
const changed = new Set<(from: string, to: string) => void>();

/** Save what's open: it still counts as the old account's. Returns a way to stop. */
export function beforeDraftOwnerChanges(save: () => void): () => void {
  leaving.add(save);
  return () => void leaving.delete(save);
}

/**
 * Show the new account's drafts. `from` is '' when someone signs in, who keeps
 * what they were writing. Runs in the order added. Returns a way to stop.
 */
export function onDraftOwnerChange(show: (from: string, to: string) => void): () => void {
  changed.add(show);
  return () => void changed.delete(show);
}

/** Save whatever is being written now, for the account writing it. */
export function saveOpenDrafts(): void {
  for (const save of [...leaving]) run(save);
}

function run(step: () => void): void {
  try {
    step();
  } catch (error) {
    console.error('[Drafts] Changing account:', error);
  }
}

userPublickey.subscribe((pubkey) => {
  const from = get(owner);
  const to = pubkey || '';
  if (from === to) return;
  saveOpenDrafts();
  owner.set(to);
  for (const show of [...changed]) run(() => show(from, to));
});
