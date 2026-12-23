import { findDraftCopies } from '$lib/nip37DraftService';

type Dated = { id: string; updatedAt: number };

/**
 * For drafts a sync is about to upload: the date (ms) to give each one, or null
 * to leave it. `onRelays` is what the sync's read returned. That read can end
 * before every relay has answered, so a draft it didn't return is asked for by
 * id first, and waits for a later sync when too few relays answer.
 *
 * An upload is dated when the draft was changed, not now: a relay that didn't
 * answer may have a newer copy from another device, and keeps it then.
 */
export async function uploadDates(
  owner: string,
  drafts: Dated[],
  onRelays: ReadonlyMap<string, number>
): Promise<(draft: Dated) => number | null> {
  const missing = drafts.map((d) => d.id).filter((id) => !onRelays.has(id));
  const copies = missing.length > 0 ? await findDraftCopies(owner, missing) : null;
  return ({ id, updatedAt }) => {
    let there = onRelays.get(id);
    if (there === undefined) {
      if (!copies) return null;
      const copy = copies.get(id);
      if (copy && (copy.foreign || copy.createdAt >= updatedAt)) return null;
      there = copy?.createdAt;
    }
    return there === undefined ? updatedAt : Math.max(updatedAt, there + 1000);
  };
}
