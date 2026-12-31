/**
 * A recipe draft as the event publishing it would send, for showing it on the
 * real recipe page. It is built with the composer's own functions, so the two
 * can't differ. It is never signed and never leaves this browser.
 */
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import type { RecipeDraft } from '$lib/draftStore';
import { recipeAddress } from '$lib/recipeAddress';
import {
  buildRecipeEventTags,
  buildRecipeMarkdown,
  recipeStateFromDraft
} from '$lib/sidecar/recipeBridge';

export const draftPreviewPath = (draftId: string) => `/drafts/${encodeURIComponent(draftId)}`;

export function recipeDraftPreviewEvent(
  draft: RecipeDraft,
  pubkey: string,
  ndk?: NDK,
  now = Date.now()
): NDKEvent {
  const state = recipeStateFromDraft(draft, pubkey);
  if (!state.title.trim()) state.title = 'Untitled recipe';
  // From the draft's own title, as publishing it does.
  const { identifier } = recipeAddress(draft.address, pubkey, draft.title, draft.id);
  const event = new NDKEvent(ndk);
  event.kind = 30023;
  event.pubkey = pubkey;
  event.created_at = Math.floor(now / 1000);
  event.content = buildRecipeMarkdown(state);
  event.tags = buildRecipeEventTags(state, identifier);
  // Not a real event id: it only keeps the stand-in photo the same between edits.
  event.id = `preview-${draft.id}`;
  return event;
}
