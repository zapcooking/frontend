import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { candidateFromEvent, type DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import { cheffyRecipeItems } from './cheffyRecipe';
import { findRecipesFor, readMessages } from './find';
import { foodsInRecipes, ingredientKeys, matchingFoods, namedFoods } from './foods';
import { RULED_OUT } from './ruledOutFoods';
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
  const names = (text: string, extra?: Set<string>) => namedFoods(text, extra).map((f) => f.label);
  const cases: Array<[string, string[]]> = [
    ['What’s a 30-minute chicken dinner for two?', ['chicken']],
    ['I have eggs, spinach and sweet potatoes', ['eggs', 'spinach', 'sweet potatoes']],
    ['something quick and easy tonight', []],
    ['I’d like something sweet and light', []],
    ['chicken thighs and coconut milk', ['chicken', 'coconut milk']],
    ['chicken, no mushrooms', []],
    ['free-range chicken', ['chicken']],
    ['dinner without nuts, eggs or milk', []],
    ['I’m allergic to shrimp and eggs. Maybe salmon?', []],
    ['egg-free pasta', []],
    ['I don’t have much time, something with salmon', ['salmon']],
    ['I don’t know what to do with this chicken', ['chicken']],
    ['not sure what to make with beef', ['beef']],
    ['not too spicy chicken', ['chicken']],
    ['no more than 30 minutes, chicken please', ['chicken']],
    ['I don’t want anything with bacon', []]
  ];
  for (const [text, want] of cases) it(text, () => expect(names(text)).toEqual(want));

  for (const text of [
    'My daughter has an egg allergy',
    'My son gets hives from eggs',
    'I need to stay away from shrimp',
    'My son is allergic to peanuts',
    'alergic to eggs, chicken is ok',
    'eggs make me sick',
    'eggs and I do not get along',
    'I cant eat shrimp',
    'my kids wont touch mushrooms',
    'we’re avoiding milk',
    'reacts badly to nuts',
    'shellfish sensitivity, shrimp especially',
    'a rash after eating tomatoes',
    'anything but chicken',
    'tired of chicken',
    'hold the mushrooms',
    'leave the eggs out',
    'vegetarian, and I used to love chicken',
    'not sure what to make, my son has a milk allergy'
  ]) {
    it(`matches nothing: ${text}`, () => expect(names(text)).toEqual([]));
  }

  it('plain requests still match', () => {
    const plain: Array<[string, string[]]> = [
      ['Chicken dinner for two', ['chicken']],
      ['what can I make with chicken', ['chicken']],
      ['chicken and rice tonight', ['chicken', 'rice']],
      ['I have ground beef, onions and rice', ['ground beef', 'onions', 'rice']],
      ['kid friendly pasta', ['pasta']],
      ['use up leftover chicken', ['chicken']],
      ['Quick salmon in less than 30 minutes, please!', ['salmon']],
      ['not sure what to cook, I’ve got eggs', ['eggs']],
      ['use up chicken for dinner', ['chicken']],
      ['what can I do with chicken', ['chicken']],
      ['chicken in around 30 minutes', ['chicken']],
      ['slow cooker beef stew for 6 people', ['beef']]
    ];
    for (const [text, want] of plain) expect(names(text), text).toEqual(want);
  });

  it('learns foods our list lacks from the recipes, but no other words', () => {
    const extra = foodsInRecipes(
      ingredientKeys(recipe('x', ['8 oz lentils', 'salt to taste', '1 cup warm water']).content)
    );
    expect(names('a dinner with lentils', extra)).toEqual(['lentils']);
    expect(names('a dinner with lentils')).toEqual([]);
  });

  it('a word learned from a recipe can’t make a message about a replacement match', () => {
    const lines = ['1 cup egg substitute', '1 egg replacer', '1 milk alternative', '2 eggs'];
    const extra = foodsInRecipes(ingredientKeys(recipe('x', lines).content));
    expect(extra).toContain('substitute');
    for (const text of RULED_OUT) expect(names(text, extra), text).toEqual([]);
  });
  it('matches the food itself, not something made from it', () => {
    const has = (line: string, text: string) =>
      matchingFoods(ingredientKeys(recipe('x', [line]).content), namedFoods(text));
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
  it('an allergy anywhere in the conversation stops the matching', () => {
    const allergy = 'My daughter has an egg allergy';
    expect(read(['eggs and rice', allergy]).foods).toEqual([]);
    expect(read([allergy, 'eggs and rice']).foods).toEqual([]);
    expect(read(['a cake with eggs', 'now a dessert', allergy]).foods).toEqual([]);
    // Written elsewhere in the chat, and not part of this search.
    const r = readMessages(['eggs and rice'], {}, new Set(), SATURDAY, [allergy]);
    expect(r.foods).toEqual([]);
    expect(read(['eggs and rice']).foods).toHaveLength(2);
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
  it('with an allergy, no food is moved up or labelled', async () => {
    const eggs = recipe('z-eggs', ['3 eggs']);
    const r = await search('My daughter has an egg allergy', deps([A, B, eggs]));
    expect(titles(r)).toEqual(['a-pasta', 'b-soup', 'z-eggs']);
    expect(r.recipes.flatMap((x) => x.foods)).toEqual([]);
    expect(r.foods).toEqual([]);
    const later = await findRecipesFor(['eggs'], {}, deps([A, eggs]), SATURDAY, ['egg allergy']);
    expect(later.recipes.flatMap((x) => x.foods)).toEqual([]);
  });
  it('no message that may rule a food out gets a label or changes the order', async () => {
    const recipes = [
      ...['egg', 'shrimp', 'peanuts', 'milk', 'strawberries', 'chicken', 'beans', 'pasta'],
      ...['butter', 'garlic', 'rice', 'nuts', 'bacon', 'apples', 'tofu', 'soy sauce']
    ].map((food, i) => recipe(`z${String.fromCharCode(97 + i)}-${food}`, [`1 cup ${food}`]));
    const d = deps([A, B, C, ...recipes]);
    const got: string[] = [];
    for (const text of RULED_OUT) {
      const alone = await search(text, d);
      const before = await findRecipesFor(['eggs and chicken'], {}, d, SATURDAY, [text]);
      for (const r of [alone, before]) {
        const labelled = r.recipes.flatMap((x) => x.foods);
        const first = titles(r)[0];
        if (labelled.length || r.foods.length || (first && first !== 'a-pasta')) got.push(text);
      }
    }
    expect(got).toEqual([]);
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

describe('headings among the ingredients, as Cheffy really writes them', () => {
  const names = (lines: string) =>
    cheffyRecipeItems(`# X\n\n## Ingredients\n${lines}\n\n## Directions\n1. Cook.`).items.map(
      (i) => i.name
    );
  it('leaves out a bold line on its own', () => {
    expect(
      names(
        '- **For the pasta**\n  - 4 eggs\n  - ½ tsp salt\n\n**Sauce**\n- 1 tbsp **sugar**\n- Salt'
      )
    ).toEqual(['eggs', 'salt', 'sugar', 'Salt']);
  });
  it('keeps ingredients that are all bold, and bold ones with an amount', () => {
    expect(names('- **Salt**\n- **Pepper**\n- 2 eggs')).toEqual(['Salt', 'Pepper', 'eggs']);
    expect(names('- **2 eggs**\n- 1 cup rice\n- 1 lime')).toEqual(['eggs', 'rice', 'lime']);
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
    expect(noFoodsText(['chicken', 'eggs'])).toBe(
      'I couldn’t find a recipe with chicken or eggs. Here are some others.'
    );
    expect(noFoodsText(['chicken', 'sweet potatoes'])).toBe(
      'I couldn’t find a recipe with chicken or sweet potatoes. Here are some others.'
    );
    expect(foundText(['One', 'Two'])).toBe('Found 2 recipes: One and Two.');
  });
  it('the search path has no API route in it', () => {
    for (const file of ['find.ts', 'foods.ts', 'cheffyRecipe.ts']) {
      expect(readFileSync(`src/lib/tasteTest/${file}`, 'utf8')).not.toMatch(/\bfetch\(|\/api\//);
    }
  });
});
