# Sous Chef cooking (Prep and Cook views)

Status: **behind `PUBLIC_SOUS_CHEF_COOK_ENABLED`, off by default.** No environment sets it.
The link import flow on `/souschef` is unchanged.

## Entry points

Both open the same page, `/souschef/cook`, with the same typed context
(`src/lib/souschef/cook/context.ts`):

| Entry | Recipe | Servings | Swaps |
| --- | --- | --- | --- |
| Recipe page, "Cook with Sous Chef" (above Ingredients) | the page's recipe | the recipe's yield × the multiplier picked on the ingredient list, when the yield is one whole number | none |
| Meal Planner, a recipe slot → "Cook with Sous Chef" | the slot's recipe | household servings from cooking preferences (that flag must be on too), else the recipe's yield | the keto swaps approved for that recipe, read back from the day note the keto dinner draft writes |

```ts
interface CookingContext {
  v: 1;
  recipe: string;               // 30023:<pubkey>:<d>, public recipes only
  servings: number | null;
  servingsSource: 'recipe' | 'selected' | 'planned';
  swaps: IngredientSwap[];      // only pairs from the keto adaptation table
  origin: { kind: 'recipe' } | { kind: 'plan'; week; day; slot };
}
```

The context is saved in this tab's `sessionStorage` (`zc.sousChef.cook.v1:<id>`). The URL
carries only the recipe coordinate and the random id, so servings and swaps don't end up
in history entries or shared links. A link opened without its session shows the recipe as
written and says so. Stored contexts are re-validated on read; a swap that isn't in the
adaptation table is rejected.

## What the page does

- Loads the original recipe with `fetchEventWithRelayHints` (as the recipe page does) and
  reads its ingredients and directions with `recipeSections`.
- **Prep:** servings (session-only stepper), what to do first (step 1, then later steps with
  lead time: preheat, marinate, chill…), equipment named in the directions, ingredients,
  ingredient prep words, and Nourish for the original recipe.
- **Cook:** one step at a time, Back/Next and arrow keys, position kept for the tab
  session. Step text, order and times are the recipe's own.
- **Scaling** reuses `scaleIngredientLine` through the keto draft's `scaleLineSafely`: a line
  scales only when the recipe states one whole-number yield and the scaled line still parses
  as the same ingredient. Other amounts are labeled "as written".
- **Adaptations** are labeled as such. A swapped line shows the original beside it and notes
  that its amount was carried over, not checked. A step whose text mentions a swapped
  ingredient is marked "Needs your review" beside the unchanged step, because the app can't
  establish method or timing changes.
- **Nutrition** is the original recipe's Nourish analysis (this device's cache, then the
  published analysis), read-only. With swaps it says the figures describe the original, not
  the adapted dish. Nothing calls `/api/nourish`, writes the cache, or publishes.

No AI is called. Nothing on the page writes to the recipe, meal plan, grocery list, profile,
model settings or flags; the only writes are the tab's own session keys.

## Testing

- `src/lib/souschef/cook/cook.test.ts`: fixtures for a direct open, a planned dinner with
  a serving change and approved swaps, a missing recipe, unscaled amounts and step navigation.
- `scripts/qa/souschef-cook/demo.mjs`: browser demo with synthetic keys, an offline relay
  fixture and an encrypted planned week:

```
pnpm build && PUBLIC_SOUS_CHEF_COOK_ENABLED=true PUBLIC_KITCHEN_PROFILE_ENABLED=true \
  pnpm preview --port 4173 --host 127.0.0.1
COOK_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/souschef-cook/demo.mjs /tmp/cook-shots
```
