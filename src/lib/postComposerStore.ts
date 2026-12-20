import { get, writable, type Writable } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import type { ComposerRestore } from './scheduledList';
import { onDraftOwnerChange } from './draftOwner';
import {
  monoComposerOpen,
  monoQuotedNote,
  monoPrefillText,
  monoRestore,
  monoSchedulePreset,
  openMonoComposer,
  closeMonoComposer,
  openMonoWithQuote,
  clearMonoQuotedNote,
  openMonoWithText,
  openMonoRestored,
  openMonoAt,
  type MonoSchedulePreset
} from './monoComposerStore';

/**
 * Compatibility facade backed by `monoComposerStore`.
 * Every legacy note/poll/quote/schedule entry point routes straight into the
 * Monocomposer modal without changing existing callers.
 */
export const postComposerOpen: Writable<boolean> = {
  subscribe: monoComposerOpen.subscribe,
  set(open: boolean) {
    if (open) openMonoComposer('notes');
    else closeMonoComposer();
  },
  update(fn: (value: boolean) => boolean) {
    const next = fn(get(monoComposerOpen));
    if (next) openMonoComposer('notes');
    else closeMonoComposer();
  }
};

export const quotedNoteStore = monoQuotedNote;

export function openComposerWithQuote(nevent: string, event: NDKEvent) {
  openMonoWithQuote(nevent, event);
}

export function clearQuotedNote() {
  clearMonoQuotedNote();
}

export const composerPrefillText = monoPrefillText;

export function openComposerWithText(text: string) {
  openMonoWithText(text);
}

export const composerRestore = monoRestore;

export function openComposerRestored(restore: ComposerRestore) {
  openMonoRestored(restore);
}

export type ComposerSchedulePreset = MonoSchedulePreset;
export const composerSchedulePreset = monoSchedulePreset;

export function openComposerAt(preset: ComposerSchedulePreset) {
  openMonoAt(preset);
}

// Legacy parked note draft store kept as a no-op compatibility export while
// callers/tests transition away from DraftDock.
export const noteDraftDocked = writable<{ preview: string } | null>(null);

onDraftOwnerChange((from) => {
  if (!from) return;
  noteDraftDocked.set(null);
});
