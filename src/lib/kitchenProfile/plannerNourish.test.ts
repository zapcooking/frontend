import { describe, it, expect } from 'vitest';
import {
  isWeeknightDinnerSelection,
  maxMinutesForSelection,
  plannerDefaultsFromProfile,
  plannerFieldsFromProfile,
  type MaxMinutesSource
} from './planner';
import type { MealPlanDayKey, MealSlotKey } from '$lib/mealplan/schema';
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
    expect(plannerFieldsFromProfile(d, { servings: '', maxMinutes: '', maxMinutesSource: 'profile', manualUsePantry: false })).toEqual([
      'pantryRanking'
    ]);
    expect(plannerFieldsFromProfile(d, { servings: '', maxMinutes: '', maxMinutesSource: 'profile', manualUsePantry: true })).toEqual([]);
  });

  it('a value the cook changed for this plan is no longer attributed to the profile', () => {
    const d = plannerDefaultsFromProfile({ householdServings: 3, weeknightMaxMinutes: 25 });
    expect(plannerFieldsFromProfile(d, { servings: '3', maxMinutes: '25', maxMinutesSource: 'profile', manualUsePantry: false })).toEqual([
      'servings',
      'maxMinutes'
    ]);
    // Svelte number inputs hand back numbers once edited.
    expect(plannerFieldsFromProfile(d, { servings: 6, maxMinutes: 25, maxMinutesSource: 'profile', manualUsePantry: false })).toEqual([
      'maxMinutes'
    ]);
    expect(plannerFieldsFromProfile(d, { servings: null, maxMinutes: '', maxMinutesSource: 'cook', manualUsePantry: false })).toEqual(
      []
    );
  });
});

describe('weeknight dinner limit → Max time (regression)', () => {
  const WEEKNIGHTS: MealPlanDayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
  const ALL_DAYS: MealPlanDayKey[] = [...WEEKNIGHTS, 'sat', 'sun'];
  const defaults = plannerDefaultsFromProfile({ householdServings: 3, weeknightMaxMinutes: 25 });

  /** Mirrors CheffyPlanModal: open → selection changes → cook edits, using the same helpers. */
  function session(days: MealPlanDayKey[], mealSlots: MealSlotKey[]) {
    const state = { days, mealSlots, value: '' as string | number | null, source: 'profile' as MaxMinutesSource };
    const sync = () => {
      state.value = maxMinutesForSelection(defaults, state, state);
    };
    sync();
    return {
      state,
      select(next: { days?: MealPlanDayKey[]; mealSlots?: MealSlotKey[] }) {
        Object.assign(state, next);
        sync();
      },
      edit(value: string | number | null) {
        state.value = value;
        state.source = 'cook';
      },
      hints: () =>
        plannerFieldsFromProfile(defaults, {
          servings: '3',
          maxMinutes: state.value,
          maxMinutesSource: state.source,
          manualUsePantry: false
        })
    };
  }

  it('weeknight-only dinner plans prefill the saved limit', () => {
    expect(isWeeknightDinnerSelection(WEEKNIGHTS, ['dinner'])).toBe(true);
    expect(isWeeknightDinnerSelection(['tue', 'thu'], ['dinner'])).toBe(true);
    const s = session(['mon', 'wed'], ['dinner']);
    expect(s.state.value).toBe('25');
    expect(s.hints()).toEqual(['servings', 'maxMinutes']);
  });

  it('mixed plans, weekend dinners and non-dinner slots leave Max time unset', () => {
    const cases: [MealPlanDayKey[], MealSlotKey[]][] = [
      [ALL_DAYS, ['dinner']], // the modal's default selection includes the weekend
      [['sat', 'sun'], ['dinner']],
      [WEEKNIGHTS, ['lunch', 'dinner']],
      [WEEKNIGHTS, ['breakfast']],
      [['mon'], ['dinner', 'snack']]
    ];
    for (const [days, slots] of cases) {
      expect(isWeeknightDinnerSelection(days, slots)).toBe(false);
      const s = session(days, slots);
      expect(s.state.value).toBe('');
      expect(s.hints()).toEqual(['servings', 'maxMinutesNotApplied']);
    }
    expect(isWeeknightDinnerSelection([], ['dinner'])).toBe(false);
    expect(isWeeknightDinnerSelection(WEEKNIGHTS, [])).toBe(false);
  });

  it('slot changes after opening update or clear only the profile-derived value', () => {
    const s = session(ALL_DAYS, ['dinner']);
    expect(s.state.value).toBe('');
    s.select({ days: WEEKNIGHTS }); // drop the weekend
    expect(s.state.value).toBe('25');
    s.select({ mealSlots: ['lunch', 'dinner'] }); // add lunch
    expect(s.state.value).toBe('');
    s.select({ mealSlots: ['dinner'] });
    expect(s.state.value).toBe('25');
    s.select({ days: [...WEEKNIGHTS, 'sat'] });
    expect(s.state.value).toBe('');
  });

  it('a value the cook entered survives slot changes and is never written back', () => {
    const s = session(WEEKNIGHTS, ['dinner']);
    s.edit(40);
    for (const sel of [{ days: ALL_DAYS }, { mealSlots: ['lunch', 'dinner'] as MealSlotKey[] }, { days: WEEKNIGHTS, mealSlots: ['dinner'] as MealSlotKey[] }]) {
      s.select(sel);
      expect(s.state.value).toBe(40);
      expect(s.hints()).toEqual(['servings']);
    }
    // Entering a value on a weekend plan (where nothing was prefilled) also sticks.
    const w = session(ALL_DAYS, ['dinner']);
    w.edit(60);
    w.select({ days: WEEKNIGHTS });
    expect(w.state.value).toBe(60);
    // The defaults (what the profile holds) are untouched by any of it.
    expect(defaults.maxMinutes).toBe('25');
  });

  it('a value the cook cleared stays cleared, even back on a weeknight plan', () => {
    const s = session(WEEKNIGHTS, ['dinner']);
    s.edit(null); // Svelte number input after clearing
    s.select({ days: ALL_DAYS });
    s.select({ days: WEEKNIGHTS });
    expect(s.state.value).toBeNull();
    expect(s.hints()).toEqual(['servings']);
  });

  it('no saved limit: Max time stays empty and no time hint', () => {
    const none = plannerDefaultsFromProfile({ householdServings: 3 });
    expect(maxMinutesForSelection(none, { days: WEEKNIGHTS, mealSlots: ['dinner'] }, { value: '', source: 'profile' })).toBe('');
    expect(
      plannerFieldsFromProfile(none, { servings: '3', maxMinutes: '', maxMinutesSource: 'profile', manualUsePantry: false })
    ).toEqual(['servings']);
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
