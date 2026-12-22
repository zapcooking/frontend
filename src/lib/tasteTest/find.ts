/**
 * "Find a recipe" (docs/taste-test.md): up to three of our cooks' recipes for what the cook
 * wrote. The same search as Find a dinner, on the device, with no AI and no message used.
 * Recipes with the foods the cook named come first.
 */
import type { KitchenProfile } from '$lib/kitchenProfile/profile';
import {
  canCook,
  fitsRequest,
  MAX_OTHER_RECIPES,
  readableRecipe,
  toFound,
  type FoundRecipe,
  type KeeperDeps,
  type RecipeEvent
} from '$lib/keepers/find';
import { keeperAddress } from '$lib/keepers/keepers';
import { namesOtherCourse, parseKeeperRequest, type KeeperRequest } from '$lib/keepers/request';
import type { DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import {
  foodsInRecipes,
  ingredientKeys,
  matchingFoods,
  mayRuleOutFood,
  namedFoods,
  type NamedFood
} from './foods';

/** Extra ones to check, in case some are gone or no longer fit. */
const TO_CHECK = 12;

export interface RecipeForCook extends FoundRecipe {
  /** The current version, for the grocery window. */
  event: RecipeEvent;
  /** The foods the cook named that it has. */
  foods: string[];
}

export interface RecipeSearch {
  /** `failed`: recipes couldn't be loaded, so nothing is known about what fits. */
  status: 'found' | 'none' | 'failed';
  request: KeeperRequest;
  /** The foods the cook named. Empty if anything they wrote may rule a food out. */
  foods: string[];
  recipes: RecipeForCook[];
}

/**
 * What the cook's messages ask for, newest first. A later message wins, one detail at a
 * time: "a chicken dinner", then "under 20 minutes". A dessert or a drink starts over.
 * `alsoSaid`: the rest of what they wrote, read only for allergies and foods to avoid.
 */
export function readMessages(
  messages: readonly string[],
  profile: KitchenProfile,
  extra: ReadonlySet<string> = new Set(),
  now?: Date,
  alsoSaid: readonly string[] = []
): { request: KeeperRequest; foods: NamedFood[] } {
  const startsOver = messages.findIndex(
    (m) => namesOtherCourse(m) && parseKeeperRequest(m, {}).meal === null
  );
  const texts = startsOver < 0 ? messages : messages.slice(0, startsOver + 1);

  // An allergy counts for the whole conversation, also before a dessert started over. So does
  // anything else that isn't a plain request: it could be an allergy in words we don't know.
  const foods = [...messages, ...alsoSaid].some((text) => mayRuleOutFood(text, extra))
    ? []
    : (texts.map((text) => namedFoods(text, extra)).find((named) => named.length) ?? []);

  const stated = texts.map((text) => parseKeeperRequest(text, {}, { now }));
  const read = (i: number, dinnerByDefault = false) =>
    parseKeeperRequest(texts[Math.max(i, 0)] ?? '', profile, { now, dinnerByDefault });
  const mealAt = stated.findIndex((r) => r.meal);
  const timeAt = stated.findIndex((r) => r.maxMinutes);
  const servingsAt = stated.findIndex((r) => r.servings);
  // Nothing to go on: this is about tonight's dinner.
  const base = read(mealAt, startsOver < 0 && !foods.length);
  return {
    foods,
    request: {
      meal: base.meal,
      maxMinutes: timeAt < 0 ? base.maxMinutes : read(timeAt).maxMinutes,
      servings: read(servingsAt).servings
    }
  };
}

export async function findRecipesFor(
  messages: readonly string[],
  profile: KitchenProfile,
  deps: Pick<KeeperDeps, 'discoverCommunity' | 'fetchCurrent'>,
  now?: Date,
  alsoSaid: readonly string[] = []
): Promise<RecipeSearch> {
  const discovered = await deps.discoverCommunity().catch((err) => {
    console.warn('[TasteTest] Recipes failed to load', err);
    return [] as DiscoveredRecipe[];
  });
  const known = discovered.map((r) => ({ r, ingredients: ingredientKeys(r.content ?? '') }));
  const { request, foods } = readMessages(
    messages,
    profile,
    foodsInRecipes(known.flatMap((x) => x.ingredients)),
    now,
    alsoSaid
  );
  const answer = (status: RecipeSearch['status'], recipes: RecipeForCook[] = []) => ({
    status,
    request,
    foods: foods.map((f) => f.label),
    recipes
  });
  // There are always some, so none at all means relays didn't answer.
  if (!discovered.length) return answer('failed');

  const taggedDinner = (r: DiscoveredRecipe) =>
    request.meal === 'dinner' && r.tags.some((t) => /\bdinner$/i.test(t)) ? 0 : 1;
  const fitting = known
    .map(({ r, ingredients }) => ({
      r,
      a: keeperAddress(r.a),
      matched: matchingFoods(ingredients, foods).length
    }))
    .filter(
      (x): x is typeof x & { a: string } =>
        x.a !== null && fitsRequest(x.r, request) && canCook(x.r.content)
    )
    // By title and address last, so it never depends on which relay answered first.
    .sort(
      (x, y) =>
        y.matched - x.matched ||
        taggedDinner(x.r) - taggedDinner(y.r) ||
        x.r.title.localeCompare(y.r.title) ||
        x.a.localeCompare(y.a)
    )
    .slice(0, TO_CHECK);
  if (!fitting.length) return answer('none');

  // Some may be this device's copies: confirm each is still there and still fits.
  const current = await deps
    .fetchCurrent(fitting.map((x) => x.a))
    .catch(() => new Map<string, RecipeEvent>());
  if (!current.size) return answer('failed');
  const recipes: RecipeForCook[] = [];
  for (const { a } of fitting) {
    const event = current.get(a);
    const recipe = readableRecipe(event);
    if (!event || !recipe || !fitsRequest(recipe, request) || !canCook(event.content)) continue;
    const matched = matchingFoods(ingredientKeys(event.content), foods);
    recipes.push({ ...toFound(recipe, a), event, foods: matched });
  }
  // An edit may have taken a food out since. The order of the rest stays.
  recipes.sort((x, y) => y.foods.length - x.foods.length);
  return recipes.length ? answer('found', recipes.slice(0, MAX_OTHER_RECIPES)) : answer('none');
}
