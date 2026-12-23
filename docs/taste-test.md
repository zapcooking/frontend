# Cook+ Taste Test

A cook with free Cheffy messages can go from a question, to a recipe, to a saved grocery list.
One Cook+ offer follows the saved list. Members get the same buttons and no offer.

**Off in production, on for previews.** The switch is `PUBLIC_TASTE_TEST_ENABLED` in
`wrangler.jsonc`; only exactly `true` turns it on. It covers the server changes too.

## What it changes

| Part | Switch on |
|---|---|
| Free replies | Up to 2,048 tokens, like members' (700 when off) |
| A reply that was cut off | An error, for members too. See [Replies that were cut off](ai/architecture.md) |
| Under Cheffy's latest answer | **Find a recipe** |
| Cheffy's own recipe | **Add to groceries** |
| Find a dinner | Each result also has **See recipe** and **Add to groceries** |
| No free messages left | A search box in place of the Cook+ card, which moves below it and gets smaller |

## Finding a recipe

`src/lib/tasteTest/find.ts` runs on the device: no AI, no message used. It takes the time, meal and
servings from what the cook wrote (a later message changes one detail at a time), then puts recipes
with the foods they named first and says which. Foods come from word lists and from the recipes'
own ingredients (`foods.ts`).

**Allergies and foods to avoid.** Foods are matched only when everything the cook wrote in the
conversation is a plain request: foods, times, and words on a short list such as "dinner", "quick"
and "with" (`REQUEST_WORDS`). Any other word, an emoji, a "no" or an allergy, and no food is moved
to the top or labelled "Has …". Missing a match is fine; labelling an allergen as wanted isn't. So
don't add a word to the list if it could turn a food down. Messages that must never match are in
`ruledOutFoods.ts`. **Recipes with a food to avoid aren't removed**: the search doesn't check
allergies or diets, and says so beside the results.

It looks through the 150 recipes the discovery search loads, not every recipe. If none loads, or
none can be confirmed on relays, it says recipes couldn't be loaded rather than that nothing fits.

## The grocery list

- Our cooks' recipes are added as they are on the recipe page.
- Cheffy's recipe has no address. Each ingredient is saved as if typed by hand, with a name and an
  amount, and no recipe link or source ([contract](grocery-contract.md)). Everything goes on the
  list: items already in My Kitchen aren't left off, unlike with our cooks' recipes.
- "Your list is saved" and the offer show only once a relay has every change. Otherwise the usual
  grocery messages show, with Try again.

**Not now** closes the offer for good in that browser (`zapcooking:taste-test-offer-closed`). An
account whose membership couldn't be checked gets no offer. While the offer is on screen, the site's
round "+" and "back to top" buttons are hidden so they don't cover it.

## Browser steps

`scripts/qa/taste-test/demo.mjs` runs the spec's on-screen tests on a preview: phone width, keyboard
only, saving that fails, and the switch off. Relays and AI replies are made up. `BROWSER=webkit` runs
it in Safari's engine, which isn't the same as Safari on an iPhone.

## Before it's switched on

- Auditor's pass, and Seth's yes to the wording (`src/lib/tasteTest/copy.ts`) and to opening it.
- ZC-SEC-009 closed, the OpenAI spending limit set, and the free-message limits on.
- Done 2026-12-21: 20 full recipes asked for on the preview site with free accounts, none cut off
  (longest 1,147 tokens, on production's chat model). Again if that model or its prompt changes.
- A real `cut_off=length` line seen in the logs.
