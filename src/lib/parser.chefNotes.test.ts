// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('$lib/nostr', () => ({ ndk: { subscribe: vi.fn() } }));
vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: vi.fn().mockResolvedValue(null)
}));

import { parseMarkdownForEditing } from './parser';

// A real Cheffy chat reply (gpt-6-luna, synthetic prompt, captured in a
// local smoke test). It copies the prompt template's heading verbatim:
// `## Chef's notes (optional)`. CheffyRecipeCard's "Save to editor" uses
// parseMarkdownForEditing's chefNotes / ingredients / directions /
// information fields, so the notes used to be dropped silently.
const LUNA_RECIPE = readFileSync(
  resolve('src/test/fixtures/cheffy-luna-recipe-optional-notes.md'),
  'utf8'
);

const LUNA_NOTES = [
  '- If the pan looks crowded, use two pans; crowded potatoes steam instead of browning.',
  '- Boneless thighs cook faster—start checking around 25–30 minutes.',
  '- Add a handful of green beans to the pan for the final 15–20 minutes.'
].join('\n');

function recipe(notesHeading: string): string {
  return [
    '# Test Soup',
    '',
    'A short summary.',
    '',
    '## Details',
    '⏲️ Prep time: 10 minutes',
    '🍳 Cook time: 20 minutes',
    '🍽️ Servings: 2',
    '',
    '## Ingredients',
    '- 1 cup lentils',
    '- 2 cups broth',
    '',
    '## Directions',
    '1. Simmer the lentils in the broth.',
    '2. Season and serve.',
    '',
    notesHeading,
    '- Freeze leftovers.'
  ].join('\n');
}

describe("parseMarkdownForEditing: Chef's notes heading", () => {
  it("keeps notes under the template's `(optional)` heading (captured Luna reply)", () => {
    const parsed = parseMarkdownForEditing(LUNA_RECIPE);

    expect(parsed.chefNotes).toBe(LUNA_NOTES);
    expect(parsed.information).toEqual({
      prepTime: '15 minutes',
      cookTime: '40–50 minutes',
      servings: '4'
    });
    expect(parsed.ingredients).toHaveLength(10);
    expect(parsed.ingredients[0]).toBe('4 bone-in, skin-on chicken thighs (about 2 lb)');
    expect(parsed.ingredients[9]).toBe('2 tablespoons chopped parsley, for serving (optional)');
    expect(parsed.directions).toHaveLength(4);
    expect(parsed.directions[0]).toMatch(/^Heat the oven to 425°F/);
    expect(parsed.directions[3]).toMatch(/^Let the chicken rest for 5 minutes\./);
    // Notes never leak into the directions list.
    expect(parsed.directions.join('\n')).not.toContain('green beans');
  });

  it('still parses the plain `## Chef\'s notes` heading', () => {
    const parsed = parseMarkdownForEditing(recipe("## Chef's notes"));
    expect(parsed.chefNotes).toBe('- Freeze leftovers.');
    expect(parsed.ingredients).toEqual(['1 cup lentils', '2 cups broth']);
    expect(parsed.directions).toEqual(['Simmer the lentils in the broth.', 'Season and serve.']);
  });

  it('accepts `(optional)` case-insensitively, like the plain heading', () => {
    expect(parseMarkdownForEditing(recipe("## Chef's Notes (Optional)")).chefNotes).toBe(
      '- Freeze leftovers.'
    );
  });

  for (const heading of [
    "## Chef's notes and tips",
    "## Chef's notes (serves 4)",
    "## Chef's notesy",
    "## Chef's notes (optional) extra"
  ]) {
    it(`does not treat "${heading}" as the notes section`, () => {
      const parsed = parseMarkdownForEditing(recipe(heading));
      expect(parsed.chefNotes).toBeUndefined();
      expect(parsed.ingredients).toEqual(['1 cup lentils', '2 cups broth']);
      expect(parsed.directions).toEqual(['Simmer the lentils in the broth.', 'Season and serve.']);
    });
  }
});
