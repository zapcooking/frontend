/**
 * Synthetic fixtures for the keto dinner draft. No real accounts: the
 * pubkeys are placeholders and the Nourish data is made up, shaped like
 * prompt-v4 macros.
 *
 * Saved recipes:
 *   S1 Garlic Butter Salmon       tag keto, Nourish 6 g (this device's cache), 25 min
 *   S2 Chicken Fajita Bowl        no tag,   Nourish 14 g (published analysis), 30 min
 *   S3 Weeknight Lasagna          no tag,   Nourish 48 g, 75 min (over a 45 min limit)
 * Community recipes:
 *   C1 Zucchini Noodle Carbonara  tag low-carb, NO nutrition data
 *   C2 Beef and Broccoli with Rice no tag,  Nourish 52 g (over); rice → adaptation
 *   C3 Steak with Herb Butter     tag keto, Nourish ROUGH 3 g
 *   C4 Sheet-Pan Chicken Thighs   no tag,   Nourish 9 g but servings NOT parsed
 *   C5 Cauliflower Mac            tag keto, Nourish 12 g for an EARLIER version (stale)
 *   C6 Overnight Oats             breakfast: never a dinner
 *   S1 again                      (also in the community feed: stays "saved")
 */

import type { NourishMacros } from '$lib/nourish/types';
import type { MealPlan } from '$lib/mealplan/schema';
import type { DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import type { StoredEstimate } from '$lib/mealplan/ketoDraft/nourishLookup';

export const SAVED_AUTHOR = '5a'.repeat(32);
export const COMMUNITY_AUTHOR = 'c0'.repeat(32);

export const A = {
  S1: `30023:${SAVED_AUTHOR}:garlic-butter-salmon`,
  S2: `30023:${SAVED_AUTHOR}:chicken-fajita-bowl`,
  S3: `30023:${SAVED_AUTHOR}:weeknight-lasagna`,
  C1: `30023:${COMMUNITY_AUTHOR}:zucchini-noodle-carbonara`,
  C2: `30023:${COMMUNITY_AUTHOR}:beef-and-broccoli-with-rice`,
  C3: `30023:${COMMUNITY_AUTHOR}:steak-with-herb-butter`,
  C4: `30023:${COMMUNITY_AUTHOR}:sheet-pan-chicken-thighs`,
  C5: `30023:${COMMUNITY_AUTHOR}:cauliflower-mac`,
  C6: `30023:${COMMUNITY_AUTHOR}:overnight-oats`
} as const;

function recipe(
  a: string,
  title: string,
  extra: Partial<DiscoveredRecipe> & { ingredients: string[] }
): DiscoveredRecipe {
  return { a, title, tags: [], content: `# ${title}\n\n## Ingredients\n${extra.ingredients.map((i) => `- ${i}`).join('\n')}`, ...extra };
}

export const SAVED: DiscoveredRecipe[] = [
  recipe(A.S1, 'Garlic Butter Salmon', {
    tags: ['keto', 'seafood'],
    ingredients: ['2 salmon fillets', '2 tbsp butter', '3 cloves garlic', '1 lemon'],
    prepTime: '10 min',
    cookTime: '15 min',
    servings: '2'
  }),
  recipe(A.S2, 'Chicken Fajita Bowl', {
    ingredients: ['1 lb chicken breast', '2 bell peppers', '1 onion', '1 avocado'],
    prepTime: '15 min',
    cookTime: '15 min',
    servings: '4'
  }),
  recipe(A.S3, 'Weeknight Lasagna', {
    ingredients: ['12 lasagna sheets', '1 lb ground beef', '2 cups ricotta'],
    prepTime: '30 min',
    cookTime: '45 min',
    servings: '8'
  })
];

export const COMMUNITY: DiscoveredRecipe[] = [
  recipe(A.C1, 'Zucchini Noodle Carbonara', {
    tags: ['low-carb'],
    ingredients: ['3 zucchini', '4 slices bacon', '2 eggs', '1/2 cup parmesan'],
    prepTime: '10 min',
    cookTime: '15 min'
  }),
  recipe(A.C2, 'Beef and Broccoli with Rice', {
    ingredients: ['1 lb flank steak', '2 cups broccoli', '2 cups jasmine rice', '1 tbsp brown sugar'],
    prepTime: '15 min',
    cookTime: '20 min',
    servings: '4'
  }),
  recipe(A.C3, 'Steak with Herb Butter', {
    tags: ['keto'],
    ingredients: ['2 ribeye steaks', '3 tbsp butter', '1 tbsp parsley'],
    cookTime: '20 min',
    servings: '2'
  }),
  recipe(A.C4, 'Sheet-Pan Chicken Thighs', {
    ingredients: ['6 chicken thighs', '1 head cauliflower', '2 tbsp olive oil'],
    prepTime: '10 min',
    cookTime: '35 min'
  }),
  recipe(A.C5, 'Cauliflower Mac', {
    tags: ['keto'],
    ingredients: ['1 head cauliflower', '1 cup cheddar', '1/2 cup cream'],
    prepTime: '10 min',
    cookTime: '25 min',
    servings: '4'
  }),
  recipe(A.C6, 'Overnight Oats', {
    tags: ['breakfast'],
    ingredients: ['1 cup oats', '1 cup milk'],
    prepTime: '5 min'
  }),
  // The saved salmon also shows up in the community feed.
  recipe(A.S1, 'Garlic Butter Salmon', {
    tags: ['keto', 'seafood'],
    ingredients: ['2 salmon fillets', '2 tbsp butter', '3 cloves garlic', '1 lemon'],
    prepTime: '10 min',
    cookTime: '15 min',
    servings: '2'
  })
];

/** Deterministic stand-in for SHA-256 in tests. */
export const fakeHash = async (content: string) => `h:${content.length}:${content.slice(0, 24)}`;

function macros(carbs: number, opts: Partial<NourishMacros> = {}): NourishMacros {
  return {
    perServing: { kcal: 450, protein_g: 30, carbs_g: carbs, fat_g: 25 },
    servingsUsed: 4,
    servingsParsed: true,
    confidence: 'estimate',
    method: 'llm-per100g-v1',
    ...opts
  };
}

/** Synchronously, the hash `fakeHash` gives a fixture recipe's current content. */
export async function hashOf(a: string): Promise<string> {
  const r = [...SAVED, ...COMMUNITY].find((x) => x.a === a);
  return fakeHash(r?.content ?? '');
}

/** This device's Nourish cache: only the salmon was opened here. Keyed `pubkey:d`. */
export async function deviceCache(): Promise<Map<string, StoredEstimate>> {
  return new Map([[`${SAVED_AUTHOR}:garlic-butter-salmon`, { macros: macros(6.2), contentHash: await hashOf(A.S1) }]]);
}

/** Published Nourish analyses (current prompt version), keyed by coordinate. */
export async function publishedAnalyses(): Promise<Map<string, StoredEstimate>> {
  return new Map<string, StoredEstimate>([
    [A.S2, { macros: macros(13.6), contentHash: await hashOf(A.S2) }],
    [A.S3, { macros: macros(48), contentHash: await hashOf(A.S3) }],
    [A.C2, { macros: macros(52), contentHash: await hashOf(A.C2) }],
    [A.C3, { macros: macros(3, { confidence: 'rough' }), contentHash: await hashOf(A.C3) }],
    [A.C4, { macros: macros(9, { servingsParsed: false }), contentHash: await hashOf(A.C4) }],
    [A.C5, { macros: macros(12), contentHash: 'h:hash-of-an-earlier-version' }]
    // C1: no analysis at all (missing nutrition data).
  ]);
}

/** Week 2026-W51 (Mon Dec 14 – Sun Dec 20): Wednesday dinner is already planned. */
export const WEEK = '2026-W51';
export function weekWithWednesdayDinner(): MealPlan {
  return {
    schemaVersion: 1,
    week: WEEK,
    days: {
      tue: { slots: { lunch: { type: 'text', text: 'Office lunch' } } },
      wed: { slots: { dinner: { type: 'recipe', a: `30023:${COMMUNITY_AUTHOR}:white-chicken-chili`, title: 'White Chicken Chili' } }, notes: 'Book club' }
    },
    createdAt: 1_765_000_000,
    updatedAt: 1_765_000_000
  };
}

/** Monday, Dec 14 2026, 9am local. */
export const MONDAY_MORNING = new Date(2026, 11, 14, 9, 0, 0);
