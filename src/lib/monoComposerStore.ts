import { derived, writable } from 'svelte/store';
import type { MonoTab } from '$lib/sidecar/mount';
import { composerDraftCount } from '$lib/composerDrafts';
import { onDraftOwnerChange } from '$lib/draftOwner';

/**
 * The monocomposer's modal: the tab it is open on, or null when closed.
 * One composer for notes, polls, recipes and reads, opened over whatever
 * page you are on.
 */
export const monoComposerTab = writable<MonoTab | null>(null);

/** Boolean open state for lazy-loading and modal-suppression guards. */
export const monoComposerOpen = derived(monoComposerTab, ($tab) => $tab !== null);

export function openMonoComposer(tab: MonoTab = 'notes') {
  monoComposerTab.set(tab);
}

export function closeMonoComposer() {
  monoComposerTab.set(null);
}

/**
 * Open the composer on its saved drafts. A counter, not a flag: each ask
 * is a new value, so asking again while the composer is open still opens
 * the list.
 */
export const monoComposerDraftsRequest = writable(0);

export function openMonoComposerDrafts() {
  monoComposerTab.update((tab) => tab ?? 'notes');
  monoComposerDraftsRequest.update((n) => n + 1);
}

// Signing out or switching accounts closes the composer so a draft never
// crosses pubkeys.
onDraftOwnerChange(() => {
  closeMonoComposer();
});

/** The single-slot draft list from before drafts had ids; the composer
 *  moves what it held and removes it on its next open. */
export const MONO_DRAFTS_LIST_KEY = 'zapcooking_mono_drafts_v1';

export const MONO_RECIPE_DRAFT_BASE = 'zapcooking_mono_recipe_draft';
export const MONO_ARTICLE_DRAFT_BASE = 'zapcooking_mono_article_draft';
export const MONO_LEGACY_DRAFT_KEY = 'zapcooking_mono_draft';

/** Per-account localStorage key for the monocomposer's in-progress recipe draft. */
export function monoRecipeDraftKey(pubkey: string): string {
  return `${MONO_RECIPE_DRAFT_BASE}:${pubkey || 'signed-out'}`;
}

/** Per-account localStorage key for the monocomposer's in-progress article draft. */
export function monoArticleDraftKey(pubkey: string): string {
  return `${MONO_ARTICLE_DRAFT_BASE}:${pubkey || 'signed-out'}`;
}

/** How many saved drafts an account has (notes and polls, plus the recipe
 *  and article kept on this device), read without loading the composer. */
export function monoDraftCount(pubkey: string): number {
  let n = composerDraftCount(pubkey);
  try {
    if (localStorage.getItem(monoRecipeDraftKey(pubkey))) n++;
    if (localStorage.getItem(monoArticleDraftKey(pubkey))) n++;
  } catch {
    /* storage blocked */
  }
  return n;
}
