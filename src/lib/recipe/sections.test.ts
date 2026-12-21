import { describe, it, expect, vi } from 'vitest';
import { createMarkdown, parseMarkdownForEditing } from '$lib/recipeValidator';
import { buildCookSession } from '$lib/souschef/cook/session';
import { parseIngredientsFromRecipe } from '$lib/utils/ingredientParser';
import {
  extractIngredientItems,
  markdownBeforeDirections,
  recipeSections,
  withoutIngredientsSection
} from './sections';

vi.mock('$app/environment', () => ({ browser: false }));

const RECIPE = `Intro text.

## Details
- Prep: 10 min

## Ingredients
- 2 cups flour
* 1 tsp salt

1 cup water
### For the topping
- 50 g butter

## Directions
1. Mix the flour and salt.
2. Add water and knead.

## Notes
Keeps for two days.`;

describe('recipe sections', () => {
  it('reads ingredient lines the way the recipe page shows them', () => {
    expect(extractIngredientItems(markdownBeforeDirections(RECIPE))).toEqual([
      '2 cups flour',
      '1 tsp salt',
      '1 cup water',
      '50 g butter'
    ]);
  });

  it('is empty without an Ingredients section', () => {
    expect(extractIngredientItems('Just a story.')).toEqual([]);
  });

  it('keeps the rest of the markdown when the section is removed', () => {
    const before = markdownBeforeDirections(RECIPE);
    const rest = withoutIngredientsSection(before);
    expect(rest).toContain('## Details');
    expect(rest).not.toContain('flour');
  });

  it('returns ingredients and numbered directions together', () => {
    const { ingredients, directions } = recipeSections(RECIPE);
    expect(ingredients.length).toBe(4);
    const steps = directions.flatMap((p) => p.steps.map((s) => s.text));
    expect(steps).toEqual(['Mix the flour and salt.', 'Add water and knead.']);
  });
});

describe('names of parts, such as "For the sauce"', () => {
  const recipe = (ingredients: string, directions: string) =>
    `## Ingredients\n\n${ingredients}\n\n## Directions\n\n${directions}\n`;
  const read = (ingredients: string, directions: string) => {
    const sections = recipeSections(recipe(ingredients, directions));
    return {
      ingredients: sections.ingredientParts.map((p) => [p.name, ...p.items]),
      steps: sections.directions.map((p) => [
        p.name,
        ...p.steps.map((s) => `${s.number} ${s.text}`)
      ])
    };
  };
  const CAKE = recipe(
    '- 2 eggs\n### For the sauce\n- 1 cup cream\n- 2 tbsp sugar',
    '### For the cake\n1. Mix.\n2. Bake.\n### For the sauce\n3. Whisk.'
  );

  it('are headings above their ingredients and steps', () => {
    const { ingredients, ingredientParts, directions } = recipeSections(CAKE);
    expect(ingredients).toEqual(['2 eggs', '1 cup cream', '2 tbsp sugar']);
    expect(ingredientParts).toEqual([
      { items: ['2 eggs'] },
      { name: 'For the sauce', items: ['1 cup cream', '2 tbsp sugar'] }
    ]);
    expect(directions.map((p) => [p.name, p.title, p.steps])).toEqual([
      [
        'For the cake',
        'For the cake',
        [
          { number: 1, text: 'Mix.' },
          { number: 2, text: 'Bake.' }
        ]
      ],
      ['For the sauce', 'For the sauce', [{ number: 3, text: 'Whisk.' }]]
    ]);
    expect(new Set(directions.map((p) => p.id)).size).toBe(2);
  });

  it('are left out of cook mode, scaling and grocery lists', () => {
    const cooking = buildCookSession({ title: 'Cake', content: CAKE }, { servings: 2, swaps: [] });
    if (cooking.status !== 'ok') throw new Error(cooking.status);
    expect(cooking.session.steps.map((s) => s.text)).toEqual(['Mix.', 'Bake.', 'Whisk.']);
    expect(cooking.session.ingredients.map((i) => i.original)).toEqual([
      '2 eggs',
      '1 cup cream',
      '2 tbsp sugar'
    ]);
    expect(parseIngredientsFromRecipe(CAKE).map((i) => i.originalText)).toEqual([
      '2 eggs',
      '1 cup cream',
      '2 tbsp sugar'
    ]);
  });

  it('stay in place when the recipe is edited', () => {
    const edit = parseMarkdownForEditing(CAKE, { keepEveryLine: true });
    const saved = createMarkdown(
      '',
      '',
      '',
      '',
      edit.ingredients.map((i) => `- ${i}\n`).join(''),
      edit.directions.map((s, i) => `${i + 1}. ${s}\n`).join(''),
      ''
    );
    expect(recipeSections(saved)).toEqual(recipeSections(CAKE));
  });

  it('change nothing in recipes that already have a # for something else', () => {
    expect(
      read(
        '- #10 can of plums\n- 1 cup #00 flour\n#8 shrimp',
        '1. Use pan #2.\n2. #3 is last.\n#4 Eat.'
      )
    ).toEqual({
      ingredients: [[undefined, '#10 can of plums', '1 cup #00 flour', '#8 shrimp']],
      steps: [[undefined, '1 Use pan #2.', '2 #3 is last.', '3 #4 Eat.']]
    });
    expect(parseIngredientsFromRecipe(recipe('#10 can of plums\n#yum', '1. Eat.'))).toHaveLength(1);
    expect(read('- 1 egg\n#yum', '1. Eat.\n# Note').ingredients).toEqual([[undefined, '1 egg']]);
    expect(read('- 1 egg', '1. Eat.\n# Note\n2. Rest.').steps).toEqual([
      [undefined, '1 Eat.', '2 # Note', '3 Rest.']
    ]);
  });

  it('need a space after the #s, and can come first', () => {
    const { ingredients, steps } = read('### Cake\n- 1 egg', '###Cake\n1. Mix.');
    expect(ingredients).toEqual([['Cake', '1 egg']]);
    expect(steps).toEqual([[undefined, '1 ###Cake', '2 Mix.']]);
  });

  it('never lose a step: a heading with nothing under it stays one', () => {
    expect(read('- 1 egg', '### Mix.\n### Bake.').steps).toEqual([
      [undefined, '1 Mix.', '2 Bake.']
    ]);
    expect(read('- 1 egg', '### Cake\n1. Mix.\n### Enjoy!').steps).toEqual([
      ['Cake', '1 Mix.', '2 Enjoy!']
    ]);
    expect(read('- 1 egg', '1. Mix.\n### Bake it\n#### Sauce\n2. Whisk.').steps).toEqual([
      [undefined, '1 Mix.', '2 Bake it'],
      ['Sauce', '3 Whisk.']
    ]);
  });

  it('work when the steps are written another way, and no two share a number', () => {
    expect(read('- 1 egg', '1) Mix the eggs.\n### Sauce\n1. Whisk.\n2. Pour.').steps).toEqual([
      [undefined, '1 1) Mix the eggs.'],
      ['Sauce', '2 Whisk.', '3 Pour.']
    ]);
    // Without names, the cook's own numbers are kept as before.
    expect(read('- 1 egg', '2. Whisk.\n5. Pour.').steps).toEqual([
      [undefined, '2 Whisk.', '5 Pour.']
    ]);
  });
});
