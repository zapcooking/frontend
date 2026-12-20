import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  validateMarkdownTemplate,
  parseMarkdownForEditing,
  createMarkdown,
  extractRecipeDetails,
  extractAndGroupDirections
} from './recipeValidator';
import * as parser from './parser';
import * as recipeValidator from './recipeValidator';

const SAMPLE_RECIPE = `## Chef's notes

Classic weeknight carbonara.

## Details

- ⏲️ Prep time: 10 min
- 🍳 Cook time: 15 min
- 🍽️ Servings: 4

## Ingredients

- 400g spaghetti
- 4 egg yolks
- 150g guanciale

## Directions

1. Boil salted water and cook pasta until al dente.
2. Crisp the guanciale in a skillet and toss with egg yolks off heat.
`;

describe('recipeValidator (zero-dependency module)', () => {
  it('has no static imports of markdown-it, tlds, or dompurify', () => {
    const src = readFileSync(join(process.cwd(), 'src/lib/recipeValidator.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\s+/m);
  });

  it('is the only copy: $lib/parser passes on these same functions', () => {
    const names = Object.keys(recipeValidator) as (keyof typeof recipeValidator)[];
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) expect(parser[name], name).toBe(recipeValidator[name]);
  });

  it('validates a well-formed recipe markdown template', () => {
    const res = validateMarkdownTemplate(SAMPLE_RECIPE);
    expect(typeof res).toBe('object');
    if (typeof res !== 'string') {
      expect(res.chefNotes).toBe('Classic weeknight carbonara.');
      expect(res.information).toEqual({
        prepTime: '10 min',
        cookTime: '15 min',
        servings: '4'
      });
      expect(res.ingredients).toEqual(['400g spaghetti', '4 egg yolks', '150g guanciale']);
      expect(res.directions).toHaveLength(2);
    }
  });

  it('returns an error string when required sections are missing', () => {
    expect(typeof validateMarkdownTemplate('just a regular note')).toBe('string');
  });

  it('extracts details and directions cleanly', () => {
    expect(extractRecipeDetails(SAMPLE_RECIPE)).toEqual({
      prepTime: '10 min',
      cookTime: '15 min',
      servings: '4'
    });
    const { directions } = extractAndGroupDirections(SAMPLE_RECIPE);
    expect(directions).toHaveLength(1);
    expect(directions[0].steps).toHaveLength(2);
  });

  it('round-trips createMarkdown through parseMarkdownForEditing', () => {
    const md = createMarkdown(
      'Tasty!',
      '5 min',
      '10 min',
      '2',
      '- 1 cup oats\n- 2 cups water',
      '1. Boil water.\n2. Stir in oats.',
      ''
    );
    const parsed = parseMarkdownForEditing(md);
    expect(parsed.chefNotes).toBe('Tasty!');
    expect(parsed.ingredients).toEqual(['1 cup oats', '2 cups water']);
    expect(parsed.directions).toEqual(['Boil water.', 'Stir in oats.']);
  });
});
