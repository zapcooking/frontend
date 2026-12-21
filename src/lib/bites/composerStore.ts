/** Opening the Bite composer from anywhere, and the Bite that's being posted. */
import { get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { requireAuth } from '$lib/auth/requireAuth';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import type { NostrEvent } from '$lib/relayCollect';
import { showToast } from '$lib/toast';
import { loadBiteDraft } from './draft';

export type BitePosting =
  | { phase: 'uploading'; progress: number }
  | { phase: 'publishing' }
  | { phase: 'live'; event: NostrEvent; saved: string[]; title: string }
  | { phase: 'failed'; error: string; title: string };

export const biteComposerOpen = writable(false);
/** This account has an unfinished Bite. */
export const savedBiteDraft = writable(false);
/** Set by ./posting. One at a time. */
export const bitePosting = writable<BitePosting | null>(null);

/** The last deletion a relay confirmed, so that ./posting doesn't send the Bite again. */
export const biteDeleted = writable<{ owner: string; events: NostrEvent[] } | null>(null);

export const isPosting = (posting: BitePosting | null) =>
  posting?.phase === 'uploading' || posting?.phase === 'publishing';

export async function openBiteComposer(): Promise<void> {
  if (!(await requireAuth({ kind: 'post', reason: 'Sign in to post a Bite' }))) return;
  if (isPosting(get(bitePosting))) showToast('info', 'Your last Bite is still posting.');
  else biteComposerOpen.set(true);
}

if (browser) {
  draftOwner.subscribe((pubkey) => savedBiteDraft.set(!!pubkey && !!loadBiteDraft(pubkey)));
  // Another account: nothing the last one was making stays on screen.
  onDraftOwnerChange((from) => from && biteComposerOpen.set(false));
}
