import { derived, writable } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import type { MonoTab } from '$lib/sidecar/mount';
import type { ComposerRestore } from './scheduledList';
import type { ScheduleRelayMode } from './scheduleClient';
import { composerDraftCount } from '$lib/composerDrafts';
import { onDraftOwnerChange } from '$lib/draftOwner';

export interface MonoSchedulePreset {
  publishAt: number | null;
  pickerAt: number | null;
}

/**
 * The monocomposer's modal: the tab it is open on, or null when closed.
 * One composer for notes, polls, recipes and reads, opened over whatever
 * page you are on.
 */
export const monoComposerTab = writable<MonoTab | null>(null);

/** Boolean open state for lazy-loading and modal-suppression guards. */
export const monoComposerOpen = derived(monoComposerTab, ($tab) => $tab !== null);

/** Quoted note handed to the composer (e.g. Quote Repost or Memories). */
export const monoQuotedNote = writable<{ nevent: string; event: NDKEvent } | null>(null);

/** Prefill text handed to the composer (e.g. "Share on Nostr" for a live stream). */
export const monoPrefillText = writable<string | null>(null);

/** Scheduled / unsent post on its way back into the composer (My Kitchen › Scheduled). */
export const monoRestore = writable<ComposerRestore | null>(null);

/** A publish time chosen in the Scheduled calendar. */
export const monoSchedulePreset = writable<MonoSchedulePreset | null>(null);

/** Initial relay mode override ('all' | 'pantry'), consumed once on open. */
export const monoRelayMode = writable<ScheduleRelayMode | null>(null);

export function openMonoComposer(tab: MonoTab = 'notes') {
  monoComposerTab.set(tab);
}

export function closeMonoComposer() {
  monoComposerTab.set(null);
  monoQuotedNote.set(null);
}

export function openMonoWithQuote(nevent: string, event: NDKEvent) {
  monoQuotedNote.set({ nevent, event });
  monoComposerTab.set('notes');
}

export function clearMonoQuotedNote() {
  monoQuotedNote.set(null);
}

export function openMonoWithText(text: string) {
  monoPrefillText.set(text);
  monoComposerTab.set('notes');
}

export function openMonoRestored(restore: ComposerRestore) {
  monoRestore.set(restore);
  monoRelayMode.set(restore.relayMode);
  monoComposerTab.set(restore.poll || restore.zapPoll ? 'polls' : 'notes');
}

export function openMonoAt(preset: MonoSchedulePreset) {
  monoSchedulePreset.set(preset);
  monoComposerTab.set('notes');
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

// Switching accounts closes the composer and drops any pending handoffs so a
// draft never crosses pubkeys. Someone who has just signed in (!from) keeps
// what they were writing.
onDraftOwnerChange((from) => {
  if (!from) return;
  monoComposerTab.set(null);
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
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
