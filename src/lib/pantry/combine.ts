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

/** A save that was signed and sent, whether or not any relay is known to have it. */
export interface SentSave {
  id: string;
  pantry: Pantry;
}

/**
 * What the newer pantry was built on. A save can reach a relay even though it
 * looked like it failed. If the newer pantry is one of those, or holds an item
 * that only ever existed in one, the cook's changes are the ones made since.
 */
export function baseFor(
  newer: { id: string; pantry: Pantry },
  confirmed: Pantry | null,
  sent: readonly SentSave[]
): Pantry {
  const known = confirmed ?? createEmptyPantry();
  const ids = new Set(newer.pantry.items.map((i) => i.id));
  const earlier = new Set(known.items.map((i) => i.id));
  for (const save of [...sent].reverse()) {
    if (save.id === newer.id) return save.pantry;
    const own = save.pantry.items.filter((i) => !earlier.has(i.id));
    if (own.some((i) => ids.has(i.id))) return save.pantry;
  }
  return known;
}
