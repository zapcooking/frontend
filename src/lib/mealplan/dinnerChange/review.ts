/**
 * Dinner changes: what swapping one dinner does to the week's grocery list.
 * Pure. Nothing here reads or saves anything.
 *
 * `buildReview` works out one row per ingredient, each with the item as it
 * would be saved. `applyReview` then uses exactly those items, so the saved
 * list can't differ from what the cook was shown.
 *
 * An item's `sources` say which meal each share of it is for (`tue:dinner`).
 * A row the cook leaves off keeps its item as it is: its meal shares become
 * `kept:tue:dinner`, which the automatic sync doesn't match to a meal, so a
 * later planner edit doesn't remove or change it. Add Week rebuilds those rows.
 */
import {
  consolidateIngredients,
  groceryConsolidationKey,
  recombineFromSources,
  type ConsolidationRow,
  type GroceryItemSource
} from '$lib/grocery/consolidation';
import { canonicalizeGroceryCategory, type GroceryAisle } from '$lib/grocery/categories';
import {
  isManualGroceryItem,
  isMealPlanOccurrence,
  itemFromRequirement,
  listStats,
  recipeItemKey,
  usedRecipeLinks,
  type GroceryRequirement,
  type SnapshotList,
  type SnapshotListItem
} from '$lib/grocery/requirements';
import { combineQuantities, compareQuantities } from '$lib/grocery/units';
import { classifyIngredientAgainstPantry } from '$lib/pantry/matching';
import type { PantryItem } from '$lib/pantry/schema';
import {
  draftGroceryRows,
  groceryLineKey,
  type MealScaling
} from '$lib/mealplan/ketoDraft/approval';
import type { DraftMeal } from '$lib/mealplan/ketoDraft/draft';
import { DAY_KEYS, SLOT_KEYS, type MealPlan, type MealPlanDayKey, type MealSlot } from '../schema';

export type PantryRows = Array<
  Pick<PantryItem, 'name' | 'normalizedName' | 'quantity' | 'unit' | 'isStaple'>
>;

export interface NewDinner {
  a: string;
  title: string;
  /** The recipe's yield as written. */
  servings: string | null;
  /** Ingredient lines as written, or null when they couldn't be read. */
  lines: string[] | null;
}

/**
 * - `remove`: only the old dinner needed it. - `change`: shared with another
 * meal, or used by both dinners. - `add`: only the new dinner needs it.
 * - `more`: checked off, but more is needed now.
 */
export type RowGroup = 'remove' | 'change' | 'add' | 'more';

export interface ReviewRow {
  key: string;
  group: RowGroup;
  name: string;
  /** Amount now ('' when none is written). */
  from: string;
  /** Amount after. Unused for `remove`. */
  to: string;
  /** Part of the amount couldn't be scaled to the servings asked for. */
  unscaled: boolean;
  itemId: string | null;
  /** The item to save when the row is on. Null for `remove`. */
  after: SnapshotListItem | null;
}

export type StayReason = 'checked' | 'no-sources' | 'same-amount';

export interface StayingItem {
  name: string;
  quantity: string;
  reason: StayReason;
  /** What the new dinner needs of it, when that isn't added to the item. */
  needs: string | null;
}

export interface DinnerReview {
  weekId: string;
  day: MealPlanDayKey;
  /** The dinner being replaced (null: nothing planned any more). */
  replaced: MealSlot | null;
  next: NewDinner;
  /** The week already has the new dinner: only groceries are left to save. */
  dinnerSaved: boolean;
  hasNote: boolean;
  /** `ready`: groceries can change. Otherwise only the dinner can. */
  groceries: 'ready' | 'no-list' | 'locked' | 'unreadable';
  listId: string | null;
  rows: ReviewRow[];
  staying: StayingItem[];
  inKitchen: Array<{ name: string; quantity: string }>;
  scaling: MealScaling | null;
  /** Items whose amount is the same for both dinners, pointed at the new one. */
  repointed: Map<string, SnapshotListItem>;
  /** The list's pantry matches after the change. */
  covered: GroceryRequirement[];
}

const KEPT = 'kept:';

function dinnerOccurrence(day: MealPlanDayKey): string {
  return `${day}:dinner`;
}

/** Is this the same dinner, whatever its saved title? */
export function sameDinner(
  a: MealSlot | null | undefined,
  b: MealSlot | null | undefined
): boolean {
  if (!a || !b) return !a && !b;
  if (a.type === 'recipe') return b.type === 'recipe' && a.a === b.a;
  return b.type === 'text' && a.text === b.text;
}

export function newDinnerSlot(next: Pick<NewDinner, 'a' | 'title'>): MealSlot {
  return { type: 'recipe', a: next.a, title: next.title };
}

/** The plan with only that dinner replaced. Everything else is the same objects. */
export function planWithDinner(
  plan: MealPlan,
  day: MealPlanDayKey,
  next: Pick<NewDinner, 'a' | 'title'>
): MealPlan {
  const existing = plan.days[day] ?? {};
  const slots = { ...existing.slots, dinner: newDinnerSlot(next) };
  return { ...plan, days: { ...plan.days, [day]: { ...existing, slots } } };
}

interface Need {
  key: string;
  name: string;
  category: GroceryAisle;
  sources: GroceryItemSource[];
  unscaled: boolean;
}

/**
 * What the new dinner needs, one entry per ingredient. A recipe can list an
 * ingredient twice ("1 onion" for the sauce, "2 onions" for the filling). The
 * shared consolidation keeps one line per recipe and meal, so the lines are
 * told apart while they're combined, then added up.
 */
function needsFor(
  day: MealPlanDayKey,
  next: NewDinner,
  lines: string[],
  planned: number | null
): { needs: Need[]; scaling: MealScaling | null } {
  const occurrenceId = dinnerOccurrence(day);
  const meal = { day, slot: 'dinner', kind: 'match', a: next.a, title: next.title } as DraftMeal;
  if (next.servings) meal.servings = next.servings;
  const plan = { days: { [day]: { slots: { dinner: newDinnerSlot(next) } } } } as MealPlan;
  const drafted = draftGroceryRows([meal], new Map([[next.a, lines]]), plan, planned);

  const rows: ConsolidationRow[] = drafted.rows.map((r, i) => ({
    ...r,
    occurrenceId: `${occurrenceId}#${i}`
  }));
  const needs = consolidateIngredients(rows).map((group): Need => {
    const combined = combineQuantities(group.sources.map((s) => s.quantity));
    const each = group.sources.map((s) => ({ ...s, occurrenceId }));
    // "3 cloves + 1 head" can't be one amount, so those lines stay separate.
    const sources =
      combined.amount !== undefined || !combined.display
        ? [{ ...each[0], quantity: combined.display }]
        : each;
    return {
      key: group.normalizedName,
      name: group.name,
      category: group.category,
      sources,
      unscaled: group.sources.some(
        (s) =>
          Boolean(s.quantity) &&
          drafted.unscaled.has(groceryLineKey(occurrenceId, s.originalName ?? ''))
      )
    };
  });
  return { needs, scaling: drafted.scaling[0] ?? null };
}

function withSources(item: SnapshotListItem, sources: GroceryItemSource[]): SnapshotListItem {
  const normalizedName = recipeItemKey(item);
  const combined = recombineFromSources(
    item.name,
    normalizedName,
    sources,
    canonicalizeGroceryCategory(item.category, item.name)
  );
  return {
    ...item,
    name: combined.name,
    quantity: combined.quantity,
    unit: combined.unit,
    category: combined.category,
    sources,
    recipeId: sources[0]?.recipeId,
    normalizedName,
    origin: 'recipe'
  };
}

function coveredWith(item: GroceryRequirement, sources: GroceryItemSource[]): GroceryRequirement {
  const combined = recombineFromSources(item.name, item.normalizedName, sources, item.category);
  return {
    ...item,
    name: combined.name,
    quantity: combined.quantity,
    amount: combined.amount,
    unit: combined.unit,
    sources
  };
}

function keepSources(sources: readonly GroceryItemSource[]): GroceryItemSource[] {
  return sources.map((s) =>
    isMealPlanOccurrence(s.occurrenceId) ? { ...s, occurrenceId: `${KEPT}${s.occurrenceId}` } : s
  );
}

/** Only from a recipe's own page: never part of a dinner change. */
function isRecipePageOnly(sources: readonly GroceryItemSource[]): boolean {
  return sources.every((s) => s.occurrenceId.startsWith('recipe:'));
}

export interface ReviewInput {
  weekId: string;
  day: MealPlanDayKey;
  plan: MealPlan;
  list: SnapshotList | null;
  /** No list was found, but one that couldn't be unlocked may be it. */
  listLocked?: boolean;
  /** The dinner being replaced. */
  replaced: MealSlot | null;
  next: NewDinner;
  /** Servings asked for, else the saved household; null for as written. */
  planned: number | null;
  pantry: PantryRows;
}

export function buildReview(input: ReviewInput): DinnerReview {
  const { weekId, day, plan, list, listLocked, replaced, next, planned, pantry } = input;
  const readable = Boolean(next.lines?.length);
  const { needs, scaling } = readable
    ? needsFor(day, next, next.lines ?? [], planned)
    : { needs: [], scaling: null };
  const base: DinnerReview = {
    weekId,
    day,
    replaced,
    next,
    dinnerSaved: sameDinner(plan.days[day]?.slots?.dinner, newDinnerSlot(next)),
    hasNote: Boolean(plan.days[day]?.notes?.trim()),
    groceries: !list
      ? listLocked
        ? 'locked'
        : 'no-list'
      : readable && needs.length
        ? 'ready'
        : 'unreadable',
    listId: list?.id ?? null,
    rows: [],
    staying: [],
    inKitchen: [],
    scaling,
    repointed: new Map(),
    covered: list?.pantryCovered ?? []
  };
  if (!list || base.groceries !== 'ready') return base;

  const occurrenceId = dinnerOccurrence(day);
  const oldA = replaced?.type === 'recipe' ? replaced.a : null;
  // This dinner's share: whatever recipe it was for, and a kept share of either dinner.
  const isThisDinner = (s: GroceryItemSource) =>
    s.occurrenceId === occurrenceId ||
    (s.occurrenceId === `${KEPT}${occurrenceId}` && (s.recipeId === oldA || s.recipeId === next.a));

  // Each need goes to one existing row for that ingredient, unchecked first.
  const open = new Map(needs.map((n) => [n.key, n]));
  const sourced = list.items.filter(
    (i) => !isManualGroceryItem(i) && i.sources?.length && !isRecipePageOnly(i.sources)
  );
  const needFor = new Map<string, Need>();
  for (const item of [...sourced.filter((i) => !i.checked), ...sourced.filter((i) => i.checked)]) {
    const need = open.get(recipeItemKey(item));
    if (need) {
      needFor.set(item.id, need);
      open.delete(need.key);
    }
  }

  const rows: ReviewRow[] = [];
  for (const item of list.items) {
    if (isManualGroceryItem(item)) continue;
    if (!item.sources?.length) {
      const need = open.get(recipeItemKey(item));
      if (need) open.delete(need.key);
      base.staying.push({
        name: item.name,
        quantity: item.quantity,
        reason: 'no-sources',
        needs: need ? combineQuantities(need.sources.map((s) => s.quantity)).display : null
      });
      continue;
    }
    const need = needFor.get(item.id);
    const rest = item.sources.filter((s) => !isThisDinner(s));
    if (!need && rest.length === item.sources.length) continue;

    const sources = [...rest, ...(need?.sources ?? [])];
    const after = sources.length ? withSources(item, sources) : null;
    const row = {
      key: item.id,
      name: item.name,
      from: item.quantity,
      to: after?.quantity ?? '',
      unscaled: Boolean(need?.unscaled),
      itemId: item.id
    };
    if (item.checked) {
      const difference = after ? compareQuantities(after.quantity, item.quantity) : -1;
      const enough = !after?.quantity || (difference !== null && difference <= 0);
      if (need && after && !enough) {
        rows.push({ ...row, group: 'more', after: { ...after, checked: false } });
      } else {
        base.staying.push({
          name: item.name,
          quantity: item.quantity,
          reason: 'checked',
          needs: null
        });
      }
    } else if (!after) {
      rows.push({ ...row, group: 'remove', after: null });
    } else if (compareQuantities(after.quantity, item.quantity) === 0) {
      base.repointed.set(item.id, { ...after, quantity: item.quantity, unit: item.unit });
      // Without a need, another meal keeps the item as it is: nothing to say.
      if (need) {
        base.staying.push({
          name: item.name,
          quantity: item.quantity,
          reason: 'same-amount',
          needs: null
        });
      }
    } else {
      rows.push({ ...row, group: 'change', after });
    }
  }

  const overrides = new Set(
    (list.pantryOverrides ?? []).map((n) => groceryConsolidationKey(n) || n)
  );
  const inPantry = (name: string, quantity: string) =>
    classifyIngredientAgainstPantry(
      { name, quantity, category: 'other', originalText: `${quantity} ${name}`.trim() },
      pantry
    ) === 'have';
  const addRow = (requirement: GroceryRequirement, unscaled: boolean) =>
    rows.push({
      key: `add:${requirement.normalizedName}`,
      group: 'add',
      name: requirement.name,
      from: '',
      to: requirement.quantity,
      unscaled,
      itemId: null,
      after: itemFromRequirement(requirement)
    });

  // Ingredients the cook already has, from earlier on and for the new dinner.
  const covered: GroceryRequirement[] = [];
  for (const entry of list.pantryCovered ?? []) {
    const need = open.get(entry.normalizedName);
    const rest = entry.sources.filter((s) => !isThisDinner(s));
    if (!need) {
      if (rest.length === entry.sources.length) covered.push(entry);
      else if (rest.length) covered.push(coveredWith(entry, rest));
      continue;
    }
    open.delete(need.key);
    const total = coveredWith(entry, [...rest, ...need.sources]);
    if (inPantry(total.name, total.quantity)) {
      covered.push(total);
      base.inKitchen.push({ name: total.name, quantity: total.quantity });
    } else {
      addRow(total, need.unscaled);
    }
  }
  for (const need of open.values()) {
    const combined = recombineFromSources(need.name, need.key, need.sources, need.category);
    const requirement: GroceryRequirement = {
      name: combined.name,
      normalizedName: need.key,
      quantity: combined.quantity,
      amount: combined.amount,
      unit: combined.unit,
      category: need.category,
      sources: need.sources
    };
    const have = inPantry(requirement.name, requirement.quantity);
    if (have && !overrides.has(need.key)) {
      covered.push(requirement);
      base.inKitchen.push({ name: requirement.name, quantity: requirement.quantity });
    } else {
      addRow(have ? { ...requirement, pantryOverride: true } : requirement, need.unscaled);
    }
  }

  const order: RowGroup[] = ['remove', 'change', 'add', 'more'];
  rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
  return { ...base, rows, covered };
}

/** Rows that start on: everything except "checked off, but you need more". */
export function rowsOnAtStart(review: DinnerReview): Set<string> {
  return new Set(review.rows.filter((r) => r.group !== 'more').map((r) => r.key));
}

function rowText(row: ReviewRow): string {
  return JSON.stringify([row.key, row.group, row.name, row.from, row.to, row.unscaled]);
}

/** Would both reviews change the same groceries in the same way? */
export function sameRows(a: DinnerReview, b: DinnerReview): boolean {
  if (a.groceries !== b.groceries || a.listId !== b.listId) return false;
  const texts = new Set(b.rows.map(rowText));
  return a.rows.length === b.rows.length && a.rows.every((r) => texts.has(rowText(r)));
}

/** The cook's choices carried to a rebuilt review: kept for rows that are the same. */
export function carryChoices(
  from: DinnerReview,
  on: ReadonlySet<string>,
  to: DinnerReview
): Set<string> {
  const before = new Map(from.rows.map((r) => [r.key, rowText(r)]));
  const start = rowsOnAtStart(to);
  return new Set(
    to.rows
      .filter((r) => (before.get(r.key) === rowText(r) ? on.has(r.key) : start.has(r.key)))
      .map((r) => r.key)
  );
}

/**
 * The list with the approved rows, or null when nothing in it changes.
 * With no rows on (Change dinner only, or ingredients that couldn't be
 * read), everything the old dinner needed is kept as it is.
 */
export function applyReview(
  list: SnapshotList,
  review: DinnerReview,
  on: ReadonlySet<string>
): SnapshotList | null {
  const { day, next, replaced } = review;
  const occurrenceId = dinnerOccurrence(day);
  const changing = review.rows.some((r) => on.has(r.key));
  const rowByItem = new Map(review.rows.filter((r) => r.itemId).map((r) => [r.itemId, r]));
  const isLeftover = (s: GroceryItemSource) =>
    s.occurrenceId === occurrenceId && s.recipeId !== next.a;
  let changed = false;

  const keep = (item: SnapshotListItem): SnapshotListItem => {
    if (!item.sources?.some((s) => isMealPlanOccurrence(s.occurrenceId))) return item;
    changed = true;
    return { ...item, sources: keepSources(item.sources) };
  };

  const items = list.items.flatMap((item): SnapshotListItem[] => {
    if (isManualGroceryItem(item) || !item.sources?.length) return [item];
    const row = rowByItem.get(item.id);
    if (row && on.has(row.key)) {
      changed = true;
      return row.after ? [row.after] : [];
    }
    if (item.checked) return [item];
    if (row) return [keep(item)];
    const repointed = changing ? review.repointed.get(item.id) : undefined;
    if (repointed) {
      changed = true;
      return [repointed];
    }
    return [item.sources.some(isLeftover) ? keep(item) : item];
  });

  const added = review.rows.flatMap((r) =>
    r.group === 'add' && on.has(r.key) && r.after ? [r.after] : []
  );
  if (added.length) {
    changed = true;
    // Recipe items sit above the cook's own, as Add Week orders them.
    const last = items.map((i) => !isManualGroceryItem(i)).lastIndexOf(true);
    items.splice(last + 1, 0, ...added);
  }

  let covered = list.pantryCovered ?? [];
  if (changing) {
    // A pantry match that's now too little stays one if its row was left off.
    const leftOff = new Set(
      review.rows.filter((r) => r.group === 'add' && !on.has(r.key)).map((r) => r.key)
    );
    const stay = covered
      .filter((c) => leftOff.has(`add:${c.normalizedName}`))
      .map((c) => ({ ...c, sources: keepSources(c.sources) }));
    covered = [...stay, ...review.covered];
  } else if (covered.some((c) => c.sources.some(isLeftover))) {
    changed = true;
    covered = covered.map((c) =>
      c.sources.some(isLeftover) ? { ...c, sources: keepSources(c.sources) } : c
    );
  }
  if (!changed) return null;

  const result: SnapshotList = {
    ...list,
    items,
    pantryCovered: covered.length ? covered : undefined
  };
  // The published links: add the new recipe's and drop the old one's, only as used.
  const used = new Set(usedRecipeLinks(result));
  const oldA = replaced?.type === 'recipe' ? replaced.a : null;
  const links = list.recipeLinks.filter((a) => a !== oldA || used.has(a));
  if (used.has(next.a) && !links.includes(next.a)) links.push(next.a);
  result.recipeLinks = links;
  result.stats = listStats(result);
  return result;
}

/** Recipes the list couldn't load before, without ones no longer planned. */
export function withPlannedUnresolved(list: SnapshotList, plan: MealPlan): SnapshotList {
  if (!list.unresolvedRecipes?.length) return list;
  const planned = new Set(
    DAY_KEYS.flatMap((day) =>
      SLOT_KEYS.map((slot) => {
        const entry = plan.days[day]?.slots?.[slot];
        return entry?.type === 'recipe' ? entry.a : null;
      })
    )
  );
  const left = list.unresolvedRecipes.filter((r) => planned.has(r.a));
  return { ...list, unresolvedRecipes: left.length ? left : undefined };
}

/**
 * Does this list already hold the result of approving these rows? True
 * after a save that worked without this screen seeing it, or after the
 * same approval in another tab. Reads sources only, so checking an item off
 * since then doesn't matter.
 */
export function alreadyApplied(
  list: SnapshotList | null,
  review: DinnerReview,
  on: ReadonlySet<string>
): boolean {
  if (!list) return review.groceries === 'no-list' || review.groceries === 'locked';
  const occurrenceId = dinnerOccurrence(review.day);
  const { a } = review.next;
  const keysOf = (item: SnapshotListItem | null | undefined) =>
    (item?.sources ?? []).map((s) => `${s.occurrenceId}|${s.recipeId}`);
  const hasOldShare = (item: SnapshotListItem) =>
    (item.sources ?? []).some((s) => s.occurrenceId === occurrenceId && s.recipeId !== a);

  if (!review.rows.some((r) => on.has(r.key))) {
    // Nothing of the old dinner is still tied to the plan.
    return !list.items.some((i) => !i.checked && !isManualGroceryItem(i) && hasOldShare(i));
  }
  return review.rows.every((row) => {
    const item = list.items.find((i) => i.id === row.itemId);
    if (on.has(row.key)) {
      if (row.group === 'remove') return !item;
      const wanted = keysOf(row.after);
      const candidates =
        row.group === 'add'
          ? list.items.filter((i) => recipeItemKey(i) === row.after?.normalizedName)
          : item
            ? [item]
            : [];
      return candidates.some((c) => {
        const have = new Set(keysOf(c));
        return !hasOldShare(c) && wanted.every((k) => have.has(k));
      });
    }
    // A row left off: its item is kept, no longer tied to a meal.
    if (row.group === 'add' || row.group === 'more') return true;
    return Boolean(item && !(item.sources ?? []).some((s) => isMealPlanOccurrence(s.occurrenceId)));
  });
}
