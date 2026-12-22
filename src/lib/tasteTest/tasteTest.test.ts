import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { candidateFromEvent, type DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import { cheffyRecipeItems } from './cheffyRecipe';
import { findRecipesFor, readMessages } from './find';
import { foodsInRecipes, ingredientKeys, matchingFoods, namedFoods } from './foods';
import { foundText, messagesLeft, noFoodsText } from './copy';
import { savedState, showOffer } from './savedList';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});

const PK = 'a'.repeat(64);
const SATURDAY = new Date(2026, 11, 19, 12);
const FRIDAY = new Date(2026, 11, 18, 12);

function recipe(d: string, ingredients: string[], minutes = 20, tags: string[] = []) {
  return {
    kind: 30023,
    pubkey: PK,
    created_at: 1,
    content: `## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: ${minutes - 5} min\n- 🍽️ Servings: 4\n\n## Ingredients\n\n${ingredients.map((i) => `- ${i}`).join('\n')}\n\n## Directions\n\n1. Cook it.\n`,
    tags: [['d', d], ['title', d], ['t', 'zapcooking'], ...tags.map((t) => ['t', t])]
  };
}
type Ev = ReturnType<typeof recipe>;
const deps = (community: Ev[], current: Ev[] = community) => ({
  discoverCommunity: async () =>
    community.map((e) => candidateFromEvent(e as never)).filter((r): r is DiscoveredRecipe => !!r),
  fetchCurrent: async (as: string[]) =>
    new Map(
      current
        .map((e) => [`30023:${PK}:${e.tags[0][1]}`, e] as const)
        .filter(([a]) => as.includes(a))
    )
});
const search = (message: string | string[], d: ReturnType<typeof deps>) =>
  findRecipesFor([message].flat(), {}, d, SATURDAY);
const titles = (r: { recipes: Array<{ title: string }> }) => r.recipes.map((x) => x.title);

const A = recipe('a-pasta', ['8 oz penne', '1 cup cream']);
const B = recipe('b-soup', ['4 cups chicken stock', '1 cup lentils']);
const C = recipe('c-beans', ['1 can black beans']);
const Z = recipe('z-chicken', ['2 lb chicken thighs, cubed', '1 cup rice']);

describe('foods the cook named', () => {
  const names = (text: string, extra?: Set<string>) =>
    namedFoods(text, extra).wanted.map((f) => f.label);
  const cases: Array<[string, string[]]> = [
    ['What’s a 30-minute chicken dinner for two?', ['chicken']],
    ['I have eggs, spinach and sweet potatoes', ['eggs', 'spinach', 'sweet potatoes']],
    ['something quick and easy tonight', []],
    ['I’d like something sweet and light', []],
    ['chicken thighs and coconut milk', ['chicken', 'coconut milk']],
    ['chicken, no mushrooms', ['chicken']],
    ['no mushrooms but I have chicken', ['chicken']],
    ['dinner without nuts, eggs or milk', []],
    ['I’m allergic to shrimp and eggs. Maybe salmon?', ['salmon']],
    ['egg-free pasta', ['pasta']],
    ['I don’t have much time, something with salmon', ['salmon']],
    ['I don’t know what to do with this chicken', ['chicken']],
    ['not sure what to make with beef', ['beef']],
    ['not too spicy chicken', ['chicken']],
    ['no more than 30 minutes, chicken please', ['chicken']],
    ['I don’t want anything with bacon', []]
  ];
  for (const [text, want] of cases) it(text, () => expect(names(text)).toEqual(want));

  it('learns foods our list lacks from the recipes, but no other words', () => {
    const extra = foodsInRecipes(
      ingredientKeys(recipe('x', ['8 oz lentils', 'salt to taste', '1 cup warm water']).content)
    );
    expect(names('a dinner with lentils, to my taste', extra)).toEqual(['lentils']);
    expect(names('a dinner with lentils')).toEqual([]);
  });

  it('matches the food itself, not something made from it', () => {
    const has = (line: string, text: string) =>
      matchingFoods(ingredientKeys(recipe('x', [line]).content), namedFoods(text).wanted);
    expect(has('2 lb chicken thighs, cubed', 'chicken')).toEqual(['chicken']);
    expect(has('4 cups chicken stock', 'chicken')).toEqual([]);
    expect(has('1 can coconut milk', 'milk')).toEqual([]);
    expect(has('2 sweet potatoes', 'potatoes')).toEqual([]);
    expect(has('1 tsp black pepper', 'pepper')).toEqual([]);
    expect(has('3 large eggs', 'eggs')).toEqual(['eggs']);
    expect(has('1 eggplant', 'eggs')).toEqual([]);
    // The recipe's own word, when the cook named the group.
    expect(has('2 salmon fillets', 'fish')).toEqual(['salmon']);
  });
});

describe('reading the conversation', () => {
  const read = (messages: string[], profile = {}, now = SATURDAY) =>
    readMessages(messages, profile, new Set(), now);

  it('a later message changes one detail and keeps the rest', () => {
    const r = read(['under 20 minutes', 'a chicken lunch for two']);
    expect(r.request).toEqual({
      meal: 'lunch',
      maxMinutes: { value: 20, from: 'request' },
      servings: { value: 2, from: 'request' }
    });
    expect(r.foods.map((f) => f.label)).toEqual(['chicken']);
  });
  it('a food ruled out later is not used', () => {
    expect(read(['no chicken tonight', 'a chicken dinner']).foods).toEqual([]);
  });
  it('a dessert starts over', () => {
    const r = read(['now a dessert', 'a chicken dinner in 20 minutes']);
    expect(r).toEqual({ request: { meal: null, maxMinutes: null, servings: null }, foods: [] });
  });
  it('with nothing to go on it is dinner; with a food, any meal', () => {
    expect(read(['help']).request.meal).toBe('dinner');
    expect(read([]).request.meal).toBe('dinner');
    expect(read(['what can I do with chicken']).request.meal).toBeNull();
  });
  it('saved preferences fill in what the messages leave out', () => {
    const saved = { weeknightMaxMinutes: 40, householdServings: 3 };
    expect(read(['chicken dinner'], saved, FRIDAY).request).toEqual({
      meal: 'dinner',
      maxMinutes: { value: 40, from: 'saved' },
      servings: { value: 3, from: 'saved' }
    });
  });
});

describe('finding a recipe', () => {
  it('puts recipes with the named food first, and says which food (test 5)', async () => {
    const r = await search('a 30-minute chicken dinner', deps([A, B, C, Z]));
    expect(r.status).toBe('found');
    expect(titles(r)).toEqual(['z-chicken', 'a-pasta', 'b-soup']);
    expect(r.recipes.map((x) => x.foods)).toEqual([['chicken'], [], []]);
    expect(r.recipes[0].event.content).toBe(Z.content);
  });
  it('more of the named foods beats fewer', async () => {
    const both = recipe('zz-both', ['1 lb chicken', '1 cup spinach']);
    expect(titles(await search('chicken and spinach', deps([Z, both])))).toEqual([
      'zz-both',
      'z-chicken'
    ]);
  });
  it('keeps the time limit, whatever the food', async () => {
    const slow = recipe('slow', ['1 lb chicken'], 90);
    expect(titles(await search('chicken in 30 minutes', deps([slow, A])))).toEqual(['a-pasta']);
  });
  it('goes by the current version of a recipe', async () => {
    const edited = recipe('z-chicken', ['1 lb tofu']);
    const r = await search('chicken', deps([Z], [edited]));
    expect(r.recipes.map((x) => x.foods)).toEqual([[]]);
  });
  it('nothing fits: none', async () => {
    expect((await search('dinner in 5 minutes', deps([A, Z]))).status).toBe('none');
  });
  it('recipes that could not load are not "nothing fits" (test 8)', async () => {
    expect((await search('chicken', deps([]))).status).toBe('failed');
    expect((await search('chicken', deps([Z], []))).status).toBe('failed');
    const down = {
      ...deps([Z]),
      discoverCommunity: () => Promise.reject(new Error('offline'))
    };
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    expect((await search('chicken', down)).status).toBe('failed');
  });
});

describe('Cheffy’s own recipe as groceries (test 2)', () => {
  const content = `# Lemon **Chicken**

Bright.

## Details
⏲️ Prep time: 10 min
🍳 Cook time: 20 min
🍽️ Servings: 2

## Ingredients
### Chicken
- 1 lb chicken thighs, cubed
- **2 tbsp** olive oil
- 1 to 2 cloves garlic
- ½ cup rice
**For the sauce:**
- For the topping:
- 1 lemon
- Salt and pepper to taste

## Directions
1. Cook 2 cups of water.

## Chef's notes
- 1 cup extra stock`;
  it('keeps names and amounts, and skips headings and the other sections', () => {
    expect(cheffyRecipeItems(content)).toEqual({
      title: 'Lemon Chicken',
      items: [
        { name: 'chicken thighs', quantity: '1 lb' },
        { name: 'olive oil', quantity: '2 tbsp' },
        { name: '1 to 2 cloves garlic', quantity: '' },
        { name: 'rice', quantity: '½ cup' },
        { name: 'lemon', quantity: '1' },
        { name: 'Salt and pepper to taste', quantity: '' }
      ]
    });
  });
});

describe('words and states', () => {
  it('says "saved" only when nothing is unsaved', () => {
    expect(savedState(true, true, false)).toBe('saving');
    expect(savedState(true, true, true)).toBe('failed');
    expect(savedState(true, false, false)).toBe('saved');
    expect(savedState(false, false, false)).toBe('gone');
  });
  it('the offer: only once saved, for a cook we know isn’t a member, until Not now', () => {
    expect(showOffer('saved', true, false)).toBe(true);
    for (const status of ['saving', 'failed', 'gone'] as const) {
      expect(showOffer(status, true, false)).toBe(false);
    }
    expect(showOffer('saved', false, false)).toBe(false);
    expect(showOffer('saved', true, true)).toBe(false);

    // Which accounts: 'unknown' and a check that hasn't finished aren't "not a member".
    const page = readFileSync('src/routes/cheffy/+page.svelte', 'utf8');
    expect(page).toMatch(/notAMember = membershipMap\[normalizedPk\]\?\.state === 'inactive'/);
    expect(page).toMatch(/mayOffer=\{notAMember\}/);
  });
  it('sentences', () => {
    expect(messagesLeft(2)).toBe('2 of 3 free messages left.');
    expect(noFoodsText(['chicken', 'eggs'])).toBe('None of these has chicken or eggs.');
    expect(noFoodsText(['chicken', 'sweet potatoes'])).toBe(
      'None of these has chicken or sweet potatoes.'
    );
    expect(foundText(['One', 'Two'])).toBe('Found 2 recipes: One and Two.');
  });
  it('the search path has no API route in it', () => {
    for (const file of ['find.ts', 'foods.ts', 'cheffyRecipe.ts']) {
      expect(readFileSync(`src/lib/tasteTest/${file}`, 'utf8')).not.toMatch(/\bfetch\(|\/api\//);
    }
  });
});
