import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { carbLimitLine, NO_CARB_COMPARISON } from './nourish';
import type { DietaryGoal } from './profile';
import { NOURISH_PROMPT_VERSION, type NourishMacros } from '$lib/nourish/types';

const UNDER_20: DietaryGoal = { id: 'keto', maxCarbsPerServing: 20 };
const AT_MOST_20: DietaryGoal = { ...UNDER_20, carbLimitAtMost: true };

const macros = (carbs_g: number, over: Partial<NourishMacros> = {}): NourishMacros => ({
  perServing: { kcal: 400, protein_g: 20, carbs_g, fat_g: 25 },
  servingsUsed: 4,
  servingsParsed: true,
  confidence: 'estimate',
  method: 'llm-per100g-v1',
  ...over
});

const score = (m: NourishMacros | undefined, over = {}) => ({
  macros: m,
  promptVersion: NOURISH_PROMPT_VERSION,
  recipeHash: 'same',
  scoreHash: 'same',
  ...over
});

describe('carb limit line on the Nourish card', () => {
  it('uses the approved wording, with both numbers and no verdict', () => {
    expect(carbLimitLine(UNDER_20, score(macros(14)))?.text).toBe(
      'About 14 g carbs a serving. Your limit is under 20 g.'
    );
    expect(carbLimitLine(AT_MOST_20, score(macros(31)))?.text).toBe(
      'About 31 g carbs a serving. Your limit is at most 20 g.'
    );
    expect(NO_CARB_COMPARISON).toBe(
      "We don't have a good enough carb estimate to compare with your limit."
    );
  });

  it('"under 20 g": 19 is within, 20 is not', () => {
    expect(carbLimitLine(UNDER_20, score(macros(19)))?.fit).toBe('within');
    expect(carbLimitLine(UNDER_20, score(macros(20)))?.fit).toBe('over');
  });

  it('"at most 20 g": 20 is within, 21 is not', () => {
    expect(carbLimitLine(AT_MOST_20, score(macros(20)))?.fit).toBe('within');
    expect(carbLimitLine(AT_MOST_20, score(macros(21)))?.fit).toBe('over');
  });

  it('compares the whole grams it shows', () => {
    expect(carbLimitLine(UNDER_20, score(macros(19.6)))).toEqual({
      fit: 'over',
      text: 'About 20 g carbs a serving. Your limit is under 20 g.'
    });
  });

  it("says it can't compare, and gives no figure, without a usable estimate", () => {
    const cases = {
      missing: score(undefined),
      rough: score(macros(14, { confidence: 'rough' })),
      'assumed servings': score(macros(14, { servingsParsed: false })),
      'recipe changed since': score(macros(14), { recipeHash: 'new' }),
      'score has no hash': score(macros(14), { scoreHash: undefined }),
      'recipe hash failed': score(macros(14), { recipeHash: null }),
      'earlier Nourish version': score(macros(14), { promptVersion: '3' })
    };
    for (const [name, s] of Object.entries(cases)) {
      expect(carbLimitLine(UNDER_20, s), name).toEqual({
        fit: 'unknown',
        text: NO_CARB_COMPARISON
      });
    }
  });

  it('no saved limit: no line, and never the keto default of 20 g', () => {
    expect(carbLimitLine(null, score(macros(14)))).toBeNull();
    expect(carbLimitLine(undefined, score(undefined))).toBeNull();
    expect(carbLimitLine({ id: 'keto' }, score(macros(14)))).toBeNull();
  });
});

// Svelte files aren't compiled in these tests, so their wiring is checked as text.
describe('wiring', () => {
  const read = (f: string) => readFileSync(`src/components/nourish/${f}`, 'utf8');

  it('the modal records which text a score was made for wherever it sets one', () => {
    const src = read('NourishModal.svelte');
    const set = src.match(/^\s*macros = (?!undefined).*\n.*$/gm) ?? [];
    expect(set).toHaveLength(4);
    for (const s of set) expect(s).toMatch(/\n\s*scoreHash = /);
  });

  it('the line makes no request and stores nothing', () => {
    const src = read('NourishCarbLimitNote.svelte');
    expect(src).not.toMatch(/fetch\(|localStorage|\$ndk|publish\(/);
  });

  it('scans pass no recipe, so they show no line', () => {
    expect(readFileSync('src/routes/nourish/+page.svelte', 'utf8')).not.toMatch(/recipeContent/);
  });
});
