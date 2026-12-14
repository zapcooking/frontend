/**
 * Fixtures for the Sous Chef cooking tests and the preview demo script.
 * Synthetic: no real account or recipe.
 */
import { adaptationDayNote, ketoAdaptation } from '$lib/mealplan/ketoDraft/adaptations';
import type { MealPlan } from '$lib/mealplan/schema';

export const FIXTURE_PUBKEY = 'a'.repeat(64);
export const FIXTURE_D = 'garlic-chicken-rice-bowls';
export const FIXTURE_A = `30023:${FIXTURE_PUBKEY}:${FIXTURE_D}`;
export const FIXTURE_TITLE = 'Garlic Chicken Rice Bowls';

export const FIXTURE_INGREDIENTS = [
  '2 lb chicken thighs, cubed',
  '1 cup jasmine rice',
  '2-3 cloves garlic, minced',
  '1 tbsp brown sugar',
  '2 tbsp soy sauce',
  '1 onion, diced',
  'salt to taste'
];

export const FIXTURE_DIRECTIONS = [
  'Preheat the oven to 400°F and line a baking sheet with parchment.',
  'Marinate the chicken in soy sauce, garlic and brown sugar for 30 minutes.',
  'Rinse the rice, then simmer it in a saucepan with 2 cups water for 15-18 minutes.',
  'Roast the chicken on the baking sheet for 20 minutes, until cooked through.',
  'Spoon the rice into bowls and top with the chicken and onion.'
];

export function fixtureRecipeContent(servings = '4'): string {
  return [
    '## Details',
    '',
    '- ⏲️ Prep time: 15 min',
    '- 🍳 Cook time: 35 min',
    `- 🍽️ Servings: ${servings}`,
    '',
    '## Ingredients',
    '',
    ...FIXTURE_INGREDIENTS.map((l) => `- ${l}`),
    '',
    '## Directions',
    '',
    ...FIXTURE_DIRECTIONS.map((l, i) => `${i + 1}. ${l}`),
    ''
  ].join('\n');
}

export function fixtureRecipeEvent(servings = '4') {
  return {
    kind: 30023,
    pubkey: FIXTURE_PUBKEY,
    content: fixtureRecipeContent(servings),
    tags: [
      ['d', FIXTURE_D],
      ['title', FIXTURE_TITLE],
      ['t', 'zapcooking']
    ]
  };
}

/** A week with the fixture recipe planned for Wednesday dinner and its keto swaps approved. */
export function fixturePlan(): MealPlan {
  const adaptation = ketoAdaptation(FIXTURE_INGREDIENTS);
  if (!adaptation) throw new Error('fixture needs swaps');
  return {
    schemaVersion: 1,
    week: '2026-W51',
    days: {
      wed: {
        slots: { dinner: { type: 'recipe', a: FIXTURE_A, title: FIXTURE_TITLE } },
        notes: `Shop after work.\n${adaptationDayNote(FIXTURE_TITLE, adaptation)}`
      }
    },
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000
  };
}
