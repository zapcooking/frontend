import { findDraftCopies } from '$lib/nip37DraftService';

type Dated = { id: string; updatedAt: number };

/**
 * For one draft its writer asked to save to relays: the date (ms) to give it,
 * or null when it can't go there: too few relays answered, or its id is another
 * app's. `later` is the date of a copy there that has to be merged first.
 */
export async function uploadDate(
  owner: string,
  { id, updatedAt }: Dated
): Promise<{ at: number; later?: number } | null> {
  const copies = await findDraftCopies(owner, [id]);
  if (!copies) return null;
  const copy = copies.get(id);
  if (!copy) return { at: updatedAt };
  if (copy.foreign) return null;
  const at = Math.max(updatedAt, copy.createdAt + 1000);
  return copy.createdAt >= updatedAt && !copy.deleted ? { at, later: copy.createdAt } : { at };
}

/** A signer can leave a request unanswered for good: false then, not a wait without end. */
export function inTime(saving: Promise<boolean>, ms = 90_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([saving, late]).finally(() => clearTimeout(timer));
}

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
