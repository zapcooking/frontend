/**
 * Puts the cook's changes on top of a newer version of a grocery list, saved
 * somewhere else.
 *
 * Their changes are the difference between `base`, the version they started
 * from, and `mine`. Items are matched by their fixed id, and recipe amounts by
 * the meal they're for, so doing this twice changes nothing.
 */
import type {
  GroceryItem,
  GroceryItemSource,
  GroceryList,
  PantryCoveredItem
} from '$lib/services/groceryService';
import { canonicalizeGroceryCategory } from './categories';
import { groceryConsolidationKey, grocerySourceKey, recombineFromSources } from './consolidation';
import { isManualGroceryItem, listStats, recipeItemKey, usedRecipeLinks } from './requirements';
import { toSnapshot } from './snapshot';

export interface CombinedList {
  list: GroceryList;
  /** Removed here, but kept because they were changed somewhere else. */
  kept: GroceryItem[];
  /** The result differs from the newer version, so it has to be saved. */
  changed: boolean;
}

type Row = Pick<GroceryItem, 'name' | 'quantity' | 'sources'>;

const sameText = (a?: string, b?: string) => (a ?? '').trim() === (b ?? '').trim();
/**
 * What to buy, as the cook sees it: a tick only means anything for the amount it was
 * made on. `unit` isn't compared. The text already has it ("3 cups"), and a rename in
 * another app drops the field, which would clear a tick for no reason.
 */
const sameAmount = (a: Row, b: Row) => sameText(a.quantity, b.quantity);
const sameSource = (a: GroceryItemSource | undefined, b: GroceryItemSource) =>
  !!a && sameText(a.quantity, b.quantity);
const bySource = (row: Pick<Row, 'sources'> | undefined) =>
  new Map((row?.sources ?? []).map((s) => [grocerySourceKey(s), s]));

/** The shares of `row` that `was` doesn't have, or has another amount for. */
function newShares(was: Row | undefined, row: Row): GroceryItemSource[] {
  const before = bySource(was);
  return (row.sources ?? []).filter((s) => !sameSource(before.get(grocerySourceKey(s)), s));
}

/** An item whose amount the app adds up from recipes. */
const isAddedUp = (item: GroceryItem) => !isManualGroceryItem(item) && !!item.sources?.length;

const sameRecipe = (a: GroceryItem, b: GroceryItem) => (a.recipeId ?? '') === (b.recipeId ?? '');
/** The link changed, and not because recipes were added to or taken off its amount. */
const onlyRecipeChanged = (was: GroceryItem, item: GroceryItem) =>
  !sameRecipe(was, item) && !newShares(was, item).length && !newShares(item, was).length;

/** Its name, its amount or its recipes changed. A tick, a category or a date isn't a change. */
const isChanged = (was: GroceryItem, item: GroceryItem) =>
  !sameText(was.name, item.name) ||
  !sameAmount(was, item) ||
  !sameRecipe(was, item) ||
  newShares(was, item).length > 0 ||
  newShares(item, was).length > 0;

/** Both sides' changes to the recipes behind one ingredient. */
function combineSources(was: Row, mine: Row, theirs: Row): GroceryItemSource[] {
  const before = bySource(was);
  const here = bySource(mine);
  const sources = bySource(theirs);
  for (const [key, source] of sources) {
    // Taken off here, and not changed there.
    if (!here.has(key) && sameSource(before.get(key), source)) sources.delete(key);
  }
  for (const source of newShares(was, mine)) {
    const key = grocerySourceKey(source);
    sources.set(key, { ...sources.get(key), ...source });
  }
  return [...sources.values()];
}

/** The item with these recipes behind it, and its amount added up again. */
function withSources(item: GroceryItem, sources: GroceryItemSource[]): GroceryItem {
  const normalizedName = recipeItemKey(item);
  const category = canonicalizeGroceryCategory(item.category, item.name);
  const added = recombineFromSources(item.name, normalizedName, sources, category);
  const next: GroceryItem = {
    ...item,
    name: added.name,
    quantity: added.quantity,
    unit: added.unit,
    sources,
    recipeId: sources[0]?.recipeId,
    normalizedName
  };
  if (!next.unit) delete next.unit;
  next.checked = item.checked && sameAmount(item, next);
  return next;
}

/** Sets or clears fields to match `from`. */
function copy<K extends keyof GroceryItem>(item: GroceryItem, from: GroceryItem, keys: K[]): void {
  for (const key of keys) {
    if (from[key] === undefined) delete item[key];
    else item[key] = from[key];
  }
}

/**
 * The newer item, with only what the cook changed. Null when the last recipe it
 * was for is gone. `extra`: recipes added here to an item whose amount was typed
 * in there, so they need a row of their own.
 */
function applyEdit(
  was: GroceryItem | undefined,
  mine: GroceryItem,
  theirs: GroceryItem
): { item: GroceryItem | null; extra?: GroceryItem } {
  // Nothing to compare with, so nothing says the cook changed it.
  if (!was) return { item: theirs };
  let item: GroceryItem = { ...theirs };
  let extra: GroceryItem | undefined;

  if (isAddedUp(mine) && isAddedUp(was)) {
    const added = newShares(was, mine);
    if (!isAddedUp(theirs)) {
      if (added.length) extra = withSources({ ...mine, checked: false }, added);
    } else if (added.length || newShares(mine, was).length) {
      const sources = combineSources(was, mine, theirs);
      if (!sources.length) return { item: null };
      item = withSources(item, sources);
    }
  } else if (!sameText(was.name, mine.name) || !sameAmount(was, mine)) {
    if (!sameText(was.name, mine.name)) item.name = mine.name;
    if (!sameText(was.quantity, mine.quantity)) item.quantity = mine.quantity;
    // An edited name or amount is the cook's own (docs/grocery-contract.md, rule 5).
    copy(item, mine, ['origin', 'sources', 'unit', 'normalizedName']);
  }

  // With recipes added or taken off, `withSources` has already set the link.
  const addedUp = isAddedUp(mine) && isAddedUp(was);
  if (addedUp ? onlyRecipeChanged(was, mine) : !sameRecipe(was, mine)) {
    copy(item, mine, ['recipeId']);
  }
  if (was.category !== mine.category) item.category = mine.category;
  if (!!was.pantryOverride !== !!mine.pantryOverride) copy(item, mine, ['pantryOverride']);
  const [tick, other] = was.checked !== mine.checked ? [mine, theirs] : [theirs, mine];
  item.checked =
    tick.checked && (sameAmount(item, tick) || (other.checked && sameAmount(item, other)));
  return { item: equal(item, theirs) ? theirs : item, extra };
}

/**
 * Adds a recipe's ingredient to the row that has it, or as a new one. A meal's
 * share that's already there counts once, with the amount from here.
 */
function addRecipeRow(items: GroceryItem[], row: GroceryItem): void {
  const sameName = items.filter((i) => isAddedUp(i) && recipeItemKey(i) === recipeItemKey(row));
  if (!sameName.length) {
    let { id } = row;
    while (items.some((i) => i.id === id)) id += '-2';
    items.push({ ...row, id });
    return;
  }
  for (const source of row.sources ?? []) {
    const key = grocerySourceKey(source);
    const target = sameName.findIndex((i) => bySource(i).has(key));
    const at = Math.max(target, 0);
    const shares = bySource(sameName[at]);
    if (sameSource(shares.get(key), source)) continue;
    const next = withSources(sameName[at], [
      ...shares.set(key, { ...shares.get(key), ...source }).values()
    ]);
    items[items.indexOf(sameName[at])] = next;
    sameName[at] = next;
  }
}

/** A list of keyed things: `theirs`, without what was removed here, and with what was added. */
function combineKeyed<T>(
  was: readonly T[] = [],
  mine: readonly T[] = [],
  theirs: readonly T[] = [],
  keyOf: (value: T) => string,
  merge: (was: T, mine: T, theirs: T) => T | null = (_was, _mine, value) => value
): T[] {
  const before = new Map(was.map((v) => [keyOf(v), v]));
  const here = new Map(mine.map((v) => [keyOf(v), v]));
  const there = new Set(theirs.map(keyOf));
  const kept = theirs.flatMap((value) => {
    const [old, now] = [before.get(keyOf(value)), here.get(keyOf(value))];
    if (old === undefined) return [value];
    if (now === undefined) return [];
    const merged = merge(old, now, value);
    return merged === null ? [] : [merged];
  });
  return [...kept, ...mine.filter((v) => !before.has(keyOf(v)) && !there.has(keyOf(v)))];
}

const coveredKey = (c: PantryCoveredItem) => c.normalizedName || groceryConsolidationKey(c.name);

function combineCovered(
  was: PantryCoveredItem,
  mine: PantryCoveredItem,
  theirs: PantryCoveredItem
): PantryCoveredItem | null {
  if (sameAmount(was, mine) && !newShares(was, mine).length && !newShares(mine, was).length) {
    return theirs;
  }
  const sources = combineSources(was, mine, theirs);
  if (!sources.length) return mine.sources?.length ? null : { ...theirs, ...mine };
  const category = canonicalizeGroceryCategory(theirs.category, theirs.name);
  const added = recombineFromSources(theirs.name, coveredKey(theirs), sources, category);
  return { ...theirs, name: added.name, quantity: added.quantity, unit: added.unit, sources };
}

/** The cook's own order, for the items that were here when they changed it. */
function keepOrder(was: GroceryItem[], mine: GroceryItem[], items: GroceryItem[]): GroceryItem[] {
  const [before, here, now] = [was, mine, items].map((list) => new Set(list.map((i) => i.id)));
  const shared = (list: GroceryItem[]) =>
    list.map((i) => i.id).filter((id) => before.has(id) && here.has(id) && now.has(id));
  const order = shared(mine);
  if (equal(shared(was), order)) return items;
  const byId = new Map(items.map((i) => [i.id, i]));
  const moved = new Set(order);
  return items.map((item) => (moved.has(item.id) ? byId.get(order.shift()!)! : item));
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Undefined when empty, as saved lists have it. */
const some = <T>(list: T[]) => (list.length ? list : undefined);

/** The same list, whatever its date. */
export const sameList = (a: GroceryList, b: GroceryList) =>
  equal({ ...a, updatedAt: 0 }, { ...b, updatedAt: 0 });

export function combineLists(
  base: GroceryList,
  mine: GroceryList,
  newer: GroceryList
): CombinedList {
  const before = new Map(base.items.map((i) => [i.id, i]));
  const here = new Map(mine.items.map((i) => [i.id, i]));
  const there = new Set(newer.items.map((i) => i.id));
  const kept: GroceryItem[] = [];
  const extras: GroceryItem[] = [];
  let items: GroceryItem[] = [];

  for (const theirs of newer.items) {
    const was = before.get(theirs.id);
    const now = here.get(theirs.id);
    if (now) {
      const { item, extra } = applyEdit(was, now, theirs);
      if (item) items.push(item);
      if (extra) extras.push(extra);
    } else if (!was) {
      items.push(theirs); // added there
    } else if (isChanged(was, theirs)) {
      items.push(theirs);
      kept.push(theirs);
    }
  }

  for (const now of mine.items) {
    if (there.has(now.id)) continue;
    const was = before.get(now.id);
    if (!was) {
      if (isAddedUp(now)) extras.push(now);
      else items.push(now);
    } else if (isAddedUp(was) && isAddedUp(now)) {
      // Removed there. Only what was added here since comes back.
      const added = newShares(was, now);
      if (added.length) extras.push(withSources(now, added));
      else if (onlyRecipeChanged(was, now)) items.push(now);
    } else if (isChanged(was, now)) {
      items.push(now);
    }
  }
  for (const row of extras) addRecipeRow(items, row);
  items = keepOrder(base.items, mine.items, items);

  // Added here as already in the kitchen, but there as something to buy, or the reverse.
  const toBuy = new Set(items.filter(isAddedUp).map(recipeItemKey));
  const bothThere = new Set(newer.items.filter(isAddedUp).map(recipeItemKey));
  const covered = new Set(newer.pantryCovered?.map(coveredKey));
  const pantryCovered = some(
    combineKeyed(
      base.pantryCovered,
      mine.pantryCovered,
      newer.pantryCovered,
      coveredKey,
      combineCovered
    ).filter((c) => {
      const key = coveredKey(c);
      return !toBuy.has(key) || (bothThere.has(key) && covered.has(key));
    })
  );
  const pick = <K extends keyof GroceryList>(key: K) =>
    equal(base[key] || undefined, mine[key] || undefined) ? newer[key] : mine[key];
  const itself = (value: string) => value;

  const list: GroceryList = {
    ...newer,
    title: pick('title'),
    notes: pick('notes'),
    sourceWeekId: pick('sourceWeekId'),
    items,
    pantryCovered,
    pantryOverrides: some(
      combineKeyed(base.pantryOverrides, mine.pantryOverrides, newer.pantryOverrides, itself)
    ),
    unresolvedRecipes: some(
      combineKeyed(
        base.unresolvedRecipes,
        mine.unresolvedRecipes,
        newer.unresolvedRecipes,
        (recipe) => recipe.a
      )
    ),
    stats: pick('stats')
  };
  // A link taken off here stays while something kept still uses it.
  const used = new Set(usedRecipeLinks(toSnapshot(list)));
  const links = combineKeyed(base.recipeLinks, mine.recipeLinks, newer.recipeLinks, itself);
  list.recipeLinks = [
    ...new Set([...newer.recipeLinks.filter((l) => links.includes(l) || used.has(l)), ...links])
  ];

  if (sameList(list, newer)) return { list: newer, kept, changed: false };
  list.stats = listStats(toSnapshot(list));
  list.updatedAt = Math.max(mine.updatedAt, newer.updatedAt);
  return { list, kept, changed: true };
}

/** A save that was signed and sent, whether or not any relay is known to have it. */
export interface SentList {
  id: string;
  list: GroceryList;
  /** Ids of the items that were in no version before this one. */
  added: readonly string[];
}

/** `save`, with the items first added in it. `confirmed` and `sent` are what came before. */
export function sentList(
  save: { id: string; list: GroceryList },
  confirmed: GroceryList | undefined,
  sent: readonly SentList[]
): SentList {
  const earlier = new Set(
    [confirmed, ...sent.map((s) => s.list)].flatMap((list) => list?.items.map((i) => i.id) ?? [])
  );
  return { ...save, added: save.list.items.map((i) => i.id).filter((id) => !earlier.has(id)) };
}

/**
 * What the newer version was built on. A save can reach a relay even though it
 * looked like it failed. If the newer version is one of those, or holds an item
 * first added in one, the cook's changes are the ones made since. An item in
 * the confirmed version says nothing: the newer version can have it from there.
 */
export function baseFor(
  newer: { id: string; list: GroceryList },
  confirmed: GroceryList | undefined,
  sent: readonly SentList[]
): GroceryList {
  const ids = new Set(newer.list.items.map((i) => i.id));
  const known = new Set(confirmed?.items.map((i) => i.id));
  for (const save of [...sent].reverse()) {
    if (save.id === newer.id) return save.list;
    if (save.added.some((id) => ids.has(id) && !known.has(id))) return save.list;
  }
  return (
    confirmed ?? {
      id: newer.list.id,
      title: newer.list.title,
      items: [],
      recipeLinks: [],
      createdAt: 0,
      updatedAt: 0
    }
  );
}

/** A list with nothing on it: what a new one, that no relay has, was changed from. */
const emptied = (list: GroceryList): GroceryList => ({
  id: list.id,
  title: list.title,
  items: [],
  recipeLinks: [],
  sourceWeekId: list.sourceWeekId,
  createdAt: list.createdAt,
  updatedAt: list.updatedAt
});

/**
 * `mine`, with only the changes made to it since `was`, put on `base` instead.
 * Without a `base` they go on an empty list of the same name.
 */
export function onlyChangesSince(
  was: GroceryList,
  mine: GroceryList,
  base: GroceryList | undefined
): { list: GroceryList; changed: boolean } {
  const start = base ?? emptied(was);
  const [before, here] = [was, mine].map((list) => new Set(list.items.map((i) => i.id)));
  // Taken off since, whatever `was` had changed about it.
  const items = start.items.filter((i) => here.has(i.id) || !before.has(i.id));
  const removed = items.length < start.items.length;
  const { list, changed } = combineLists(
    was,
    // Worked out again from the items, so never a change by itself.
    { ...mine, stats: was.stats },
    removed ? { ...start, items } : start
  );
  return { list, changed: changed || removed };
}
