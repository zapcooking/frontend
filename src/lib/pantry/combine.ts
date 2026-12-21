/**
 * Puts the cook's changes on top of a newer pantry, saved somewhere else.
 *
 * Their changes are the difference between `base`, the version they started
 * from, and `mine`. Items are matched by their fixed id, so doing this twice
 * changes nothing.
 */
import { createEmptyPantry, type Pantry, type PantryItem } from './schema';

export interface Combined {
  pantry: Pantry;
  /** Removed here, but kept because they were changed somewhere else. */
  kept: PantryItem[];
  /** The result differs from the newer pantry, so it has to be saved. */
  changed: boolean;
}

const sameName = (a: PantryItem, b: PantryItem) => a.name === b.name;
/** Amount and unit are one thing: "2 lb" is never mixed with "500 g". */
const sameAmount = (a: PantryItem, b: PantryItem) =>
  a.quantity === b.quantity && (a.unit ?? '') === (b.unit ?? '');
const sameStaple = (a: PantryItem, b: PantryItem) => !!a.isStaple === !!b.isStaple;
/** Not by date: a newer date alone is not a change. */
const sameItem = (a: PantryItem, b: PantryItem) =>
  sameName(a, b) && sameAmount(a, b) && sameStaple(a, b);

/** The same items, in any order. */
export const samePantry = (a: Pantry, b: Pantry) => {
  const there = new Map(b.items.map((i) => [i.id, i]));
  return (
    a.items.length === b.items.length &&
    a.items.every((i) => there.has(i.id) && sameItem(i, there.get(i.id)!))
  );
};

function withAmount(item: PantryItem, from: PantryItem): PantryItem {
  const next = { ...item, quantity: from.quantity, unit: from.unit };
  if (next.quantity === undefined) delete next.quantity;
  if (next.unit === undefined) delete next.unit;
  return next;
}

function withStaple(item: PantryItem, isStaple: boolean | undefined): PantryItem {
  const next = { ...item, isStaple: true };
  if (!isStaple) delete (next as PantryItem).isStaple;
  return next;
}

/** The newer item, with only the fields the cook changed. */
function applyEdit(base: PantryItem | undefined, mine: PantryItem, theirs: PantryItem): PantryItem {
  // Nothing to compare with, so nothing says the cook changed it.
  if (!base) return theirs;
  let item = theirs;
  if (!sameName(base, mine)) {
    item = { ...item, name: mine.name, normalizedName: mine.normalizedName };
  }
  if (!sameAmount(base, mine)) item = withAmount(item, mine);
  if (!sameStaple(base, mine)) item = withStaple(item, mine.isStaple);
  if (sameItem(item, theirs)) return theirs;
  return { ...item, updatedAt: Math.max(mine.updatedAt, theirs.updatedAt) };
}

export function combinePantries(base: Pantry, mine: Pantry, newer: Pantry): Combined {
  const before = new Map(base.items.map((i) => [i.id, i]));
  const here = new Map(mine.items.map((i) => [i.id, i]));
  const there = new Set(newer.items.map((i) => i.id));
  const kept: PantryItem[] = [];
  const items: PantryItem[] = [];

  for (const theirs of newer.items) {
    const was = before.get(theirs.id);
    const now = here.get(theirs.id);
    if (now) {
      items.push(applyEdit(was, now, theirs));
    } else if (!was) {
      items.push(theirs); // added there
    } else if (!sameItem(was, theirs)) {
      items.push(theirs);
      kept.push(theirs);
    }
  }

  for (const now of mine.items) {
    if (there.has(now.id)) continue;
    const was = before.get(now.id);
    if (was) {
      // Removed there. A staple mark alone doesn't bring it back.
      if (!sameName(was, now) || !sameAmount(was, now)) items.push(now);
      continue;
    }
    const same = items.findIndex((i) => i.normalizedName === now.normalizedName);
    if (same < 0) {
      items.push(now);
      continue;
    }
    // Added in both places: keep theirs, and fill in only what it doesn't say.
    let item = items[same];
    if (item.quantity === undefined && !item.unit) item = withAmount(item, now);
    if (now.isStaple) item = withStaple(item, true);
    if (!sameItem(item, items[same])) {
      items[same] = { ...item, updatedAt: Math.max(now.updatedAt, item.updatedAt) };
    }
  }

  const changed =
    items.length !== newer.items.length || items.some((item, i) => item !== newer.items[i]);
  return {
    pantry: changed
      ? { ...newer, items, updatedAt: Math.max(mine.updatedAt, newer.updatedAt) }
      : newer,
    kept,
    changed
  };
}

/**
 * `mine` with only the changes made since `was`, on top of `base`, the version both were
 * made from. `was` holds changes that aren't this tab's to send.
 */
export function onlyChangesSince(
  was: Pantry,
  mine: Pantry,
  base: Pantry | null
): { pantry: Pantry; changed: boolean } {
  const start = base ?? { ...was, items: [] };
  const [before, here] = [was, mine].map((p) => new Set(p.items.map((i) => i.id)));
  // Taken off since, whatever `was` had changed about it.
  const items = start.items.filter((i) => here.has(i.id) || !before.has(i.id));
  const removed = items.length < start.items.length;
  const { pantry, changed } = combinePantries(was, mine, removed ? { ...start, items } : start);
  return { pantry, changed: changed || removed };
}

/** A save that was signed and sent, whether or not any relay is known to have it. */
export interface SentSave {
  id: string;
  pantry: Pantry;
  /** Ids of items first added in it: not confirmed then, and in no earlier save. */
  added: readonly string[];
}

/** Call when a save is sent. `confirmed` and `sent` are as they were just before it. */
export function sentSave(
  id: string,
  pantry: Pantry,
  confirmed: Pantry | null,
  sent: readonly SentSave[]
): SentSave {
  const earlier = new Set(
    [confirmed, ...sent.map((save) => save.pantry)].flatMap((p) => p?.items.map((i) => i.id) ?? [])
  );
  return { id, pantry, added: pantry.items.map((i) => i.id).filter((i) => !earlier.has(i)) };
}

/**
 * What the newer pantry was built on. A save can reach a relay even though it
 * looked like it failed. Going back from the latest, it's the first save that is
 * the newer pantry, or that first added something the newer pantry has. The
 * cook's changes are the ones made since. When that can't tell two saves apart
 * it gives the earlier one, so nothing the cook added is dropped.
 *
 * An item that's confirmed by now says nothing: every later version has it.
 *
 * Grocery lists on web, Android and iOS follow the same rule.
 */
export function baseFor(
  newer: { id: string; pantry: Pantry },
  confirmed: Pantry | null,
  sent: readonly SentSave[]
): Pantry {
  const known = confirmed ?? createEmptyPantry();
  const there = new Set(newer.pantry.items.map((i) => i.id));
  for (const item of known.items) there.delete(item.id);
  for (const save of [...sent].reverse()) {
    if (save.id === newer.id || save.added.some((id) => there.has(id))) return save.pantry;
  }
  return known;
}
