/**
 * Posts the reader has just opened from a list, so the note page can show
 * them at once. A relay the page asks may not have a post the feed got
 * somewhere else.
 */
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { goto } from '$app/navigation';
import { eventPath } from '$lib/utils/eventUrl';

const MAX_NOTES = 100;
const notes = new Map<string, NDKEvent>();

export function rememberNote(event: NDKEvent | null | undefined): void {
  if (!event?.id) return;
  notes.delete(event.id);
  notes.set(event.id, event);
  if (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value as string);
}

export function rememberedNote(id: string): NDKEvent | null {
  return notes.get(id) ?? null;
}

/** Opens a post we have in hand on its own page. */
export function openNote(event: NDKEvent): Promise<void> {
  rememberNote(event);
  return goto(eventPath(event));
}
