import { describe, it, expect } from 'vitest';
import { plannerDefaultsFromProfile, plannerFieldsFromProfile } from './planner';
import { householdMacrosView, householdYieldCopy } from './nourish';
import { filterRecipeCandidates, type RecipeCandidate } from '$lib/mealplan/generation';
import type { NourishMacros } from '$lib/nourish/types';

describe('planner defaults from the profile', () => {
  it('empty profile → the form starts exactly as before', () => {
    expect(plannerDefaultsFromProfile({})).toEqual({ servings: '', maxMinutes: '', pantryFirst: false });
    expect(plannerDefaultsFromProfile(null)).toEqual({ servings: '', maxMinutes: '', pantryFirst: false });
  });

  it('prefills servings and max minutes; pantry first is a ranking hint, not the chip', () => {
    expect(
      plannerDefaultsFromProfile({ householdServings: 3, weeknightMaxMinutes: 25, pantryFirst: true })
    ).toEqual({ servings: '3', maxMinutes: '25', pantryFirst: true });
  });

  it('pantry ranking is attributed to preferences until the cook turns on Use My Pantry', () => {
    const d = plannerDefaultsFromProfile({ pantryFirst: true });
    expect(plannerFieldsFromProfile(d, { servings: '', maxMinutes: '', manualUsePantry: false })).toEqual([
      'pantryRanking'
    ]);
    expect(plannerFieldsFromProfile(d, { servings: '', maxMinutes: '', manualUsePantry: true })).toEqual([]);
  });

  it('a value the cook changed for this plan is no longer attributed to the profile', () => {
    const d = plannerDefaultsFromProfile({ householdServings: 3, weeknightMaxMinutes: 25 });
    expect(plannerFieldsFromProfile(d, { servings: '3', maxMinutes: '25', manualUsePantry: false })).toEqual([
      'servings',
      'maxMinutes'
    ]);
    // Svelte number inputs hand back numbers once edited.
    expect(plannerFieldsFromProfile(d, { servings: 6, maxMinutes: 25, manualUsePantry: false })).toEqual([
      'maxMinutes'
    ]);
    expect(plannerFieldsFromProfile(d, { servings: null, maxMinutes: '', manualUsePantry: false })).toEqual(
      []
    );
  });
});

describe('profile values drive the existing local ranking', () => {
  const candidates: RecipeCandidate[] = [
    { a: '30023:x:slow', title: 'Braise', tags: [], ingredients: ['beef'], prepTime: '20 min', cookTime: '3 hours' },
    { a: '30023:x:quick', title: 'Stir fry', tags: [], ingredients: ['tofu'], prepTime: '10 min', cookTime: '10 min' },
    {
      a: '30023:x:pantry',
      title: 'Fried rice',
      tags: [],
      ingredients: ['rice', 'egg'],
      prepTime: '10 min',
      cookTime: '10 min',
      pantry: { matchedCount: 2, totalCount: 2, matchRatio: 1, matchedIngredients: ['rice', 'egg'], missingIngredients: [] }
    }
  ];

  it('prefilled max minutes filters long recipes; pantry-first ranks pantry matches first', () => {
    const d = plannerDefaultsFromProfile({ weeknightMaxMinutes: 25, pantryFirst: true });
    const out = filterRecipeCandidates(candidates, {
      maxMinutes: Number(d.maxMinutes),
      prioritizePantry: d.pantryFirst,
      mealSlots: ['dinner']
    });
    expect(out.map((c) => c.a)).toEqual(['30023:x:pantry', '30023:x:quick']);
  });

  it('a one-off override (cleared max minutes) brings long recipes back', () => {
    const out = filterRecipeCandidates(candidates, { maxMinutes: undefined, mealSlots: ['dinner'] });
    expect(out.map((c) => c.a)).toContain('30023:x:slow');
  });
});

const macros = (over: Partial<NourishMacros> = {}): NourishMacros => ({
  perServing: { kcal: 450, protein_g: 30, carbs_g: 40, fat_g: 15 },
  servingsUsed: 4,
  servingsParsed: true,
  confidence: 'estimate',
  method: 'llm-per100g-v1',
  ...over
});

describe('Nourish household view', () => {
  it('scales the existing per-serving estimate to the household', () => {
    const v = householdMacrosView(macros(), 3);
    expect(v?.totals).toEqual({ kcal: 1350, protein_g: 90, carbs_g: 120, fat_g: 45 });
    expect(householdYieldCopy(v!)).toBe('The recipe makes 4 servings, so 1 serving left over.');
  });

  it('exact and short yields', () => {
    expect(householdYieldCopy(householdMacrosView(macros(), 4)!)).toBe(
      'The recipe makes 4 servings, just right for your household.'
    );
    expect(householdYieldCopy(householdMacrosView(macros(), 6)!)).toBe(
      'The recipe makes 4 servings. Scale it up for 6.'
    );
  });

  it('assumed servings → totals but no yield claim; rough is carried', () => {
    const v = householdMacrosView(macros({ servingsParsed: false, confidence: 'rough' }), 2);
    expect(v?.yield).toBeNull();
    expect(v?.rough).toBe(true);
  });

  it('standard result when personalization adds nothing', () => {
    expect(householdMacrosView(undefined, 4)).toBeNull();
    expect(householdMacrosView(macros(), undefined)).toBeNull();
    expect(householdMacrosView(macros(), 1)).toBeNull();
  });
});
