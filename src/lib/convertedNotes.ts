/**
 * Notes an earlier build saved as recipes (see isConvertedNote), and what their
 * writer can do about them: make them notes again, or delete them. Until then
 * they are left as they are, here and on relays.
 *
 * On relays, the recipe took the note's place under its d-tag. So the note goes
 * back under that same d-tag: it replaces the recipe, and the app it came from
 * finds it again.
 */
import { deletionWaits } from '$lib/draftDeletions';
import { get } from 'svelte/store';
import { draftOwner } from '$lib/draftOwner';
import {
  convertedNotesStore,
  deleteDraftAndWait,
  dropLocalDraft,
  relayDraftDate,
  type RecipeDraft
} from '$lib/draftStore';
import {
  NOTE_KIND,
  POLL_KIND,
  loadBlanks,
  loadDrafts,
  storeDrafts,
  writeDraft,
  type ComposerDraft
} from '$lib/composerDrafts';

/** The date relays have for it, in Unix seconds as they keep it. */
const relayDate = (id: string) => Math.floor((relayDraftDate(id) ?? 0) / 1000);

/** `draft`, to be sent again: a recipe from `at` is where its relay copy was. */
function replacing(draft: ComposerDraft, at: number): ComposerDraft {
  const k = draft.kind === 'poll' ? POLL_KIND : NOTE_KIND;
  return { ...draft, relay: { d: draft.id, k, at, sum: '' } };
}

/** The ones `owner` still has to choose about, newest first. */
export function convertedNotes(owner: string): RecipeDraft[] {
  if (get(draftOwner) !== owner) return [];
  const notes = loadDrafts(owner);
  return get(convertedNotesStore)
    .filter((d) => {
      const note = notes[d.id];
      // A sync can still find the recipe before the note has replaced it.
      return !note || (note.relay?.at ?? 0) < relayDate(d.id);
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Make these notes again. Returns how many are; a draft sync then sends them. */
export function turnIntoNotes(ids: Iterable<string>, owner: string): number {
  const chosen = new Set(ids);
  const converted = convertedNotes(owner).filter((d) => chosen.has(d.id));
  let all = loadDrafts(owner);
  let blanks = loadBlanks(owner);
  for (const { id, summary, updatedAt } of converted) {
    const at = relayDate(id);
    // Its own d-tag only if the recipe was seen there and nothing else here has
    // it: what relays hold under it may be the original.
    const own = at > 0 && !all[id];
    const fields = { kind: 'note' as const, text: summary, media: [], poll: null };
    ({ all, blanks } = writeDraft(all, blanks, own ? id : null, fields, updatedAt));
    if (at > 0) all[id] = replacing(all[id], at);
  }
  if (!converted.length || !storeDrafts(all, blanks, owner)) return 0;
  for (const { id } of converted) dropLocalDraft(id);
  return converted.length;
}

/** Delete these, one after the other: each may ask the signer. Stops when one doesn't go. Returns how many went. */
export async function deleteConvertedNotes(
  ids: Iterable<string>,
  owner: string,
  onProgress: (done: number) => void = () => {}
): Promise<number> {
  const chosen = new Set(ids);
  let done = 0;
  for (const { id } of convertedNotes(owner).filter((d) => chosen.has(d.id))) {
    if (get(draftOwner) !== owner) break;
    const all = loadDrafts(owner);
    if (all[id]) {
      // A note here has the same d-tag. Deleting that on relays would delete the
      // note, so the note is sent there again instead.
      all[id] = replacing(all[id], relayDate(id));
      if (!storeDrafts(all, loadBlanks(owner), owner)) break;
      dropLocalDraft(id);
    } else {
      const there = relayDate(id) > 0;
      await deleteDraftAndWait(id);
      // Turned down by the signer, or by every relay: that goes for the rest too.
      // This one is asked for again later.
      if (there && deletionWaits(owner, id)) break;
    }
    onProgress(++done);
  }
  return done;
}
