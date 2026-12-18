/**
 * Dinner changes, step 1: what to offer instead. The Keepers search and
 * filters, for one planned dinner. All on the device: recipe events are read
 * from relays, and there's no API route and no AI.
 */
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { loadRecipeLinesByATag } from '$lib/grocery/weekGenerate';
import {
  fetchCurrentRecipes,
  findKeepers,
  findOtherRecipes,
  type FoundRecipe,
  type KeeperDeps,
  type KeeperLookup
} from '$lib/keepers/find';
import { keeperAddress, type Keeper } from '$lib/keepers/keepers';
import { parseKeeperRequest, QUICK_MINUTES, type KeeperRequest } from '$lib/keepers/request';
import type { KitchenProfile } from '$lib/kitchenProfile/profile';
import { parseServings } from '$lib/nourish/servings';
import { candidateFromEvent } from '$lib/services/recipeDiscoveryService';
import { contextFromPlannedSlot } from '$lib/souschef/cook/context';
import { parseIngredientsFromRecipe } from '$lib/utils/ingredientParser';
import { DAY_KEYS, SLOT_KEYS, type MealPlan, type MealPlanDayKey } from '../schema';
import { mondayOfWeek } from '../week';
import { newDinnerSlot, type DinnerReview, type NewDinner } from './review';

const WEEKNIGHTS: ReadonlySet<MealPlanDayKey> = new Set(['mon', 'tue', 'wed', 'thu', 'fri']);

/**
 * Time and servings from "Anything in mind?". The saved weeknight limit
 * follows the day being changed, whatever today is.
 */
export function parseDinnerRequest(
  text: string,
  profile: KitchenProfile,
  day: MealPlanDayKey
): KeeperRequest {
  const { weeknightMaxMinutes: saved, ...rest } = profile;
  const request = parseKeeperRequest(text, rest, { dinnerByDefault: true });
  const { maxMinutes } = request;
  const useSaved =
    saved !== undefined &&
    (maxMinutes ? maxMinutes.from === 'quick' && saved < QUICK_MINUTES : WEEKNIGHTS.has(day));
  return {
    ...request,
    meal: 'dinner',
    maxMinutes: useSaved ? { value: saved, from: 'saved' } : maxMinutes
  };
}

/** Is this day today or later, in the cook's own time zone? */
export function isTodayOrLater(weekId: string, day: MealPlanDayKey, now = new Date()): boolean {
  const date = mondayOfWeek(weekId);
  date.setDate(date.getDate() + DAY_KEYS.indexOf(day));
  return date >= new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Every recipe planned this week, which includes the dinner being changed. */
export function plannedRecipes(plan: MealPlan): Set<string> {
  const out = new Set<string>();
  for (const day of DAY_KEYS) {
    for (const slot of SLOT_KEYS) {
      const entry = plan.days[day]?.slots?.[slot];
      if (entry?.type === 'recipe') out.add(keeperAddress(entry.a) ?? entry.a);
    }
  }
  return out;
}

export interface Suggestions {
  /** Keepers not already planned this week. */
  saved: number;
  keepers: Promise<KeeperLookup>;
  others: Promise<FoundRecipe[]>;
}

export function findSuggestions(
  keepers: readonly Keeper[],
  request: KeeperRequest,
  plan: MealPlan,
  deps: KeeperDeps
): Suggestions {
  const planned = plannedRecipes(plan);
  const left = keepers.filter((k) => !planned.has(k.a));
  const withoutPlanned: KeeperDeps = {
    ...deps,
    discoverCommunity: async () =>
      (await deps.discoverCommunity()).filter((r) => !planned.has(keeperAddress(r.a) ?? r.a))
  };
  return {
    saved: left.length,
    keepers: findKeepers(left, request, withoutPlanned),
    others: findOtherRecipes(left, request, withoutPlanned)
  };
}

/** The chosen recipe's yield and ingredients. `lines` is null when they can't be read. */
export async function loadNewDinner(
  ndk: NDK,
  pick: { a: string; title: string }
): Promise<NewDinner> {
  const { a, title } = pick;
  const address = keeperAddress(a);
  const event = address
    ? (await fetchCurrentRecipes(ndk, [address]).catch(() => new Map())).get(address)
    : undefined;
  if (event) {
    const lines = parseIngredientsFromRecipe(event.content || '').map((p) => p.originalText);
    const servings = candidateFromEvent(event as NDKEvent)?.servings ?? null;
    return { a, title, servings, lines: lines.length ? lines : null };
  }
  const lines = (await loadRecipeLinesByATag([a]).catch(() => new Map<string, string[]>())).get(a);
  return { a, title, servings: null, lines: lines?.length ? lines : null };
}

/**
 * The serving count Sous Chef will open the new dinner with, when it isn't
 * the count the groceries are for. Null when there's nothing to say: the
 * counts agree, no groceries are involved, the recipe has no single serving
 * count, or Sous Chef is off or can't open it.
 */
export function sousChefServings(
  review: DinnerReview,
  household: number | null,
  sousChefOn: boolean
): number | null {
  const { scaling, next, weekId, day } = review;
  if (!sousChefOn || review.groceries !== 'ready' || !scaling) return null;
  if (scaling.status === 'unknown-yield' || scaling.status === 'range-yield') return null;
  const context = contextFromPlannedSlot({
    week: weekId,
    day,
    slot: 'dinner',
    planDay: { slots: { dinner: newDinnerSlot(next) } },
    plannedServings: household
  });
  if (!context) return null;
  const recipeCount = parseServings(next.servings).n;
  const opensAt = context.servings ?? recipeCount;
  const groceriesFor = scaling.planned ?? recipeCount;
  return opensAt === groceriesFor ? null : opensAt;
}

/** Do both addresses name the same recipe, whatever the case of the author's key? */
export function isSameRecipe(a: string, b: string): boolean {
  return (keeperAddress(a) ?? a) === (keeperAddress(b) ?? b);
}
