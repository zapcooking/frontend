/** Opening the Bite composer from anywhere, and knowing there's one to finish. */
import { writable } from 'svelte/store';
import { browser } from '$app/environment';
import { requireAuth } from '$lib/auth/requireAuth';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import { loadBiteDraft } from './draft';

export const biteComposerOpen = writable(false);
/** This account has an unfinished Bite. */
export const savedBiteDraft = writable(false);

export async function openBiteComposer(): Promise<void> {
  if (!(await requireAuth({ kind: 'post', reason: 'Sign in to post a Bite' }))) return;
  biteComposerOpen.set(true);
}

if (browser) {
  draftOwner.subscribe((pubkey) => savedBiteDraft.set(!!pubkey && !!loadBiteDraft(pubkey)));
  // Another account: nothing the last one was making stays on screen.
  onDraftOwnerChange((from) => from && biteComposerOpen.set(false));
}
