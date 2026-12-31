import { derived, get, writable } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import type { MonoTab } from '$lib/sidecar/mount';
import type { ComposerRestore } from './scheduledList';
import type { ScheduleRelayMode } from './scheduleClient';
import { composerDraftCount, type SendChoices } from '$lib/composerDrafts';
import { isConvertedNote } from '$lib/draftContent';
import { onDraftOwnerChange } from '$lib/draftOwner';
import type { RecipeDraft } from '$lib/draftStore';
import { ARTICLE_DRAFTS, RECIPE_DRAFTS, readDraftList } from '$lib/draftStorage';
import { replyDraftsStore } from '$lib/replyDraftStore';
import {
  currentDraftId as articleCurrentDraftId,
  createNewDraft as createNewArticleDraft
} from '../components/reads/articleDraftStore';

export interface MonoSchedulePreset {
  publishAt: number | null;
  pickerAt: number | null;
}

export interface MonoReplyContext {
  /** Thread root event (root-scope source for NIP-10/NIP-22 tag building). */
  parentEvent: NDKEvent;
  /** Specific note/comment being answered when not a top-level reply. */
  replyTo?: NDKEvent;
  /** Extra tags appended to the published comment (e.g. [['plated', 'true']]). */
  extraTags?: string[][];
  /** Require at least one non-video photo (used by "Plate It!"). */
  requireImage?: boolean;
  /** Helper copy shown when requireImage is true and no photo is attached yet. */
  requireImageMessage?: string;
  /** Allow the GIF picker (default true; false for Plate It). */
  allowGif?: boolean;
  /** Optional header label (e.g. "Plate this recipe"). */
  title?: string;
  /** Optional prompt text shown above the editor (e.g. Plate It prompt). */
  prompt?: string;
  /** Editor placeholder (default "Write a reply..."). */
  placeholder?: string;
  /** Primary submit label (default "Reply"). */
  submitLabel?: string;
  /** Suppress the default "Reply published" toast when the caller shows its own (e.g. Plate It). */
  suppressSuccessToast?: boolean;
  /** Called with the published event after relays accept it. */
  onPosted?: ((event: NDKEvent) => void) | null;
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

/** Active reply / comment / Plate It context when replying through Monocomposer. */
export const monoReplyContext = writable<MonoReplyContext | null>(null);

/** Where the composer goes when a reply is made a quote, or a quote a reply. The draft has
 *  already moved; `send` is what was chosen when there was nothing to move, and `pow` the
 *  proof of work chosen for this post alone. */
export type MonoSwitch =
  | { reply: MonoReplyContext; send?: SendChoices; pow?: number | null }
  | {
      quote: { nevent: string; event: NDKEvent };
      draftId: string | null;
      /** The reply it was, to go back to. */
      from: MonoReplyContext;
      send?: SendChoices;
      pow?: number | null;
    };

/** The switch that opened what is on screen, until the composer closes. */
export const monoSwitch = writable<MonoSwitch | null>(null);

/** Specific recipe draft id requested when opening the Recipes tab (`'__new__'` for a blank recipe). */
export const monoRecipeDraftId = writable<string | null>(null);

/** Specific note or poll draft id requested when opening Monocomposer from /drafts. */
export const monoComposerDraftId = writable<string | null>(null);

export function openMonoComposer(tab: MonoTab = 'notes') {
  monoReplyContext.set(null);
  monoComposerTab.set(tab);
}

export function closeMonoComposer() {
  monoComposerTab.set(null);
  monoSwitch.set(null);
  monoQuotedNote.set(null);
  monoReplyContext.set(null);
  monoRecipeDraftId.set(null);
  monoComposerDraftId.set(null);
}

export function openMonoWithQuote(nevent: string, event: NDKEvent) {
  monoReplyContext.set(null);
  monoQuotedNote.set({ nevent, event });
  monoComposerTab.set('notes');
}

export function clearMonoQuotedNote() {
  monoQuotedNote.set(null);
}

export function openMonoWithText(text: string) {
  monoReplyContext.set(null);
  monoPrefillText.set(text);
  monoComposerTab.set('notes');
}

export function openMonoRestored(restore: ComposerRestore) {
  monoReplyContext.set(null);
  monoRestore.set(restore);
  monoRelayMode.set(restore.relayMode);
  monoComposerTab.set(restore.poll || restore.zapPoll ? 'polls' : 'notes');
}

export function openMonoAt(preset: MonoSchedulePreset) {
  monoReplyContext.set(null);
  monoSchedulePreset.set(preset);
  monoComposerTab.set('notes');
}

export function openMonoReply(ctx: MonoReplyContext) {
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
  monoRecipeDraftId.set(null);
  monoComposerDraftId.set(null);
  monoReplyContext.set(ctx);
  monoComposerTab.set('notes');
}

/** The open composer again, on the quote its reply became or the reply its quote became. */
export function switchMonoReplyQuote(to: MonoSwitch) {
  monoSwitch.set(to);
  if ('reply' in to) {
    openMonoReply(to.reply);
    return;
  }
  monoQuotedNote.set(to.quote);
  monoComposerDraftId.set(to.draftId);
  monoReplyContext.set(null);
  monoComposerTab.set('notes');
}

/**
 * Open Monocomposer directly on a specific saved Note or Poll draft by id.
 */
export function openMonoNoteDraft(draftId: string, kind: 'note' | 'poll' = 'note') {
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
  monoReplyContext.set(null);
  monoRecipeDraftId.set(null);
  monoComposerDraftId.set(draftId);
  monoComposerTab.set(kind === 'poll' ? 'polls' : 'notes');
}

/**
 * Open Monocomposer directly on the Reads tab for either an existing draft
 * from `articleDraftStore` or a freshly created pending draft.
 */
export function openMonoRead(draftId?: string) {
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
  monoReplyContext.set(null);
  monoRecipeDraftId.set(null);
  monoComposerDraftId.set(null);
  if (draftId) {
    articleCurrentDraftId.set(draftId);
  } else {
    createNewArticleDraft();
  }
  monoComposerTab.set('reads');
}

/**
 * Open Monocomposer directly on the Recipes tab for an existing `$lib/draftStore`
 * draft, or a blank recipe when `draftId` is omitted.
 */
export function openMonoRecipe(draftId?: string) {
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
  monoReplyContext.set(null);
  monoComposerDraftId.set(null);
  monoRecipeDraftId.set(draftId || '__new__');
  monoComposerTab.set('recipes');
}

/**
 * Open the composer on its saved drafts. A counter, not a flag: each ask
 * is a new value, so asking again while the composer is open still opens
 * the list.
 */
export const monoComposerDraftsRequest = writable(0);

export function openMonoComposerDrafts() {
  monoReplyContext.set(null);
  monoComposerTab.update((tab) => tab ?? 'notes');
  monoComposerDraftsRequest.update((n) => n + 1);
}

// Switching accounts closes the composer and drops any pending handoffs so a
// draft never crosses pubkeys. Someone who has just signed in (!from) keeps
// what they were writing.
onDraftOwnerChange((from) => {
  if (!from) return;
  monoComposerTab.set(null);
  monoSwitch.set(null);
  monoQuotedNote.set(null);
  monoPrefillText.set(null);
  monoRestore.set(null);
  monoSchedulePreset.set(null);
  monoRelayMode.set(null);
  monoReplyContext.set(null);
  monoRecipeDraftId.set(null);
  monoComposerDraftId.set(null);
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

/** How many saved drafts an account has (notes, polls, replies, reads, and
 *  recipes), read without loading the composer or hydrating remote stores. */
export function monoDraftCount(pubkey: string): number {
  let n = composerDraftCount(pubkey);
  if (pubkey) {
    n += get(replyDraftsStore).filter((d) => d.pubkey === pubkey).length;
    n += readDraftList(ARTICLE_DRAFTS, pubkey).length;
    n += readDraftList<RecipeDraft>(RECIPE_DRAFTS, pubkey).filter((d) => !isConvertedNote(d)).length;
  }
  return n;
}
