/**
 * Separate approvals: meal-plan updates (open slots only, existing meals
 * kept, adaptation noted on the day) and grocery additions (drafted
 * dinners only, adaptations swapped, pantry items left off).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
import { A, weekWithWednesdayDinner } from '../../../test/fixtures/ketoDinnerDraft';
import { buildGrocerySnapshot } from '$lib/grocery/requirements';
import {
  draftGroceryRows,
  groceryOccurrenceId,
  hasUnscaledAmount,
  mealScaling,
  notesWithAdaptation,
  placeableMeals,
  scaleLineSafely,
  scalingMessage
} from './approval';
import { adaptationSummary, adaptIngredientLines, ketoAdaptation } from './adaptations';
import type { DraftMeal } from './draft';

const salmon: DraftMeal = {
  day: 'mon',
  slot: 'dinner',
  a: A.S1,
  title: 'Garlic Butter Salmon',
  origin: 'saved',
  kind: 'match',
  evidence: { authorTag: 'keto', carbs: null },
  minutes: 25
};
const beefAdapted: DraftMeal = {
  day: 'thu',
  slot: 'dinner',
  a: A.C2,
  title: 'Beef and Broccoli with Rice',
  origin: 'community',
  kind: 'adaptation',
  evidence: null,
  adaptation: ketoAdaptation(['2 cups jasmine rice', '1 tbsp brown sugar'])!,
  minutes: 35
};

describe('meal-plan approval', () => {
  it('never places a meal in a slot that is occupied now', () => {
    const wedClash: DraftMeal = { ...salmon, day: 'wed' };
    expect(placeableMeals([salmon, wedClash], weekWithWednesdayDinner()).map((m) => m.day)).toEqual(['mon']);
  });

  it('notes an adaptation on the day, keeping existing notes, once', () => {
    const first = notesWithAdaptation('Book club', beefAdapted)!;
    expect(first).toBe(
      'Book club\nKeto adaptation for Beef and Broccoli with Rice: swap the rice for cauliflower rice; leave out the sugar. Carbs not estimated for this version.'
    );
    expect(notesWithAdaptation(first, beefAdapted)).toBe(first);
    expect(notesWithAdaptation('x', salmon)).toBeNull();
  });
});

describe('grocery approval', () => {
  const lines = new Map([
    [A.S1, ['2 salmon fillets', '2 tbsp butter', '3 cloves garlic', '1 lemon']],
    [A.C2, ['1 lb flank steak', '2 cups broccoli', '2 cups jasmine rice', '1 tbsp brown sugar']]
  ]);

  it('uses the slot as occurrence when the dinner is on the plan, a draft id otherwise', () => {
    const plan = weekWithWednesdayDinner();
    expect(groceryOccurrenceId(salmon, plan)).toBe('keto-draft:mon');
    plan.days.mon = { slots: { dinner: { type: 'recipe', a: A.S1, title: 'Garlic Butter Salmon' } } };
    expect(groceryOccurrenceId(salmon, plan)).toBe('mon:dinner');
  });

  it('adds only the drafted dinners, with the swaps applied', () => {
    const { rows } = draftGroceryRows([salmon, beefAdapted], lines, weekWithWednesdayDinner());
    const names = rows.map((r) => r.ingredient.name.toLowerCase());
    expect(names).toContain('salmon fillets');
    expect(names.some((n) => n.includes('cauliflower rice'))).toBe(true);
    expect(names.some((n) => /\bjasmine rice\b/.test(n) && !n.includes('cauliflower'))).toBe(false);
    expect(names.some((n) => n.includes('sugar'))).toBe(false);
    expect(new Set(rows.map((r) => r.recipeId))).toEqual(new Set([A.S1, A.C2]));
  });

  it('keeps pantry items off the list, as Add Week to Grocery List does', () => {
    const { rows } = draftGroceryRows([salmon], lines, null);
    const snap = buildGrocerySnapshot(rows, [
      { name: 'Butter', normalizedName: 'butter', isStaple: true },
      { name: 'Garlic', normalizedName: 'garlic', isStaple: true }
    ]);
    expect(snap.toBuy.map((r) => r.normalizedName)).not.toContain('butter');
    expect(snap.inPantry.map((r) => r.normalizedName)).toContain('butter');
  });
});

describe('grocery amounts and planned servings', () => {
  // Plan for two: the fajita bowl serves 4, the carbonara doesn't say.
  const fajita: DraftMeal = {
    day: 'tue',
    slot: 'dinner',
    a: A.S2,
    title: 'Chicken Fajita Bowl',
    origin: 'saved',
    kind: 'match',
    evidence: null,
    minutes: 30,
    servings: '4'
  };
  const carbonara: DraftMeal = {
    day: 'thu',
    slot: 'dinner',
    a: A.C1,
    title: 'Zucchini Noodle Carbonara',
    origin: 'community',
    kind: 'unverified',
    evidence: { authorTag: 'low-carb', carbs: null },
    minutes: 25
  };
  const lines = new Map([
    [A.S2, ['1 lb chicken breast', '2 bell peppers', '1 onion', '1 avocado', '2-3 cloves garlic', 'salt to taste']],
    [A.C1, ['3 zucchini', '4 slices bacon', '2 eggs', '1/2 cup parmesan']]
  ]);

  it('scales a recipe that serves 4 down to a plan for 2, with the existing scaler', () => {
    const { rows, scaling } = draftGroceryRows([fajita], lines, null, 2);
    const q = Object.fromEntries(rows.map((r) => [r.ingredient.name, r.ingredient.quantity]));
    expect(q['chicken breast']).toBe('½ lb');
    expect(q['bell peppers']).toBe('1');
    expect(q['onion']).toBe('½');
    expect(scaling[0]).toMatchObject({ status: 'scaled', planned: 2, recipeYield: '4', factor: 0.5 });
    // A range doesn't survive scaling cleanly, so that line stays as written and is labeled.
    expect(scaling[0].unscaledLines).toEqual(['2-3 cloves garlic']);
    expect(scalingMessage(scaling[0])).toBe(
      'Chicken Fajita Bowl: Planned for 2, recipe serves 4. Amounts scaled to 2 servings, except 1 line that couldn’t be scaled reliably (unscaled).'
    );
  });

  it('leaves amounts unscaled when the yield is unknown, says so, and labels each item', () => {
    const { rows, scaling, unscaled } = draftGroceryRows([fajita, carbonara], lines, null, 2);
    const s = scaling.find((x) => x.a === A.C1)!;
    expect(s).toMatchObject({ status: 'unknown-yield', planned: 2, recipeYield: null, factor: null });
    expect(scalingMessage(s)).toBe(
      'Zucchini Noodle Carbonara: Planned for 2, recipe yield unknown. Amounts are unscaled, as written in the recipe.'
    );
    const q = Object.fromEntries(rows.map((r) => [r.ingredient.name, r.ingredient.quantity]));
    expect(q['zucchini']).toBe('3');
    expect(q['slices bacon'] ?? q['bacon']).toBeDefined();
    const snap = buildGrocerySnapshot(rows, []);
    const label = (name: string) => hasUnscaledAmount(snap.toBuy.find((i) => i.normalizedName.includes(name))!, unscaled);
    expect(label('zucchini')).toBe(true); // unknown yield
    expect(label('garlic')).toBe(true); // range line in a scaled recipe
    expect(label('chicken')).toBe(false); // scaled
    expect(label('pepper')).toBe(false);
  });

  it('says when no serving count is set, or the yield is a range, or it already matches', () => {
    expect(mealScaling(fajita, null).status).toBe('no-planned');
    expect(mealScaling({ ...fajita, servings: '4-6' }, 2).status).toBe('range-yield');
    expect(mealScaling(fajita, 4).status).toBe('same');
    expect(mealScaling({ ...fajita, servings: 'Serves 4 (generously)' }, 2)).toMatchObject({ status: 'scaled', factor: 0.5 });
  });

  it('only accepts a scaled line the grocery parser reads the same way', () => {
    expect(scaleLineSafely('2 tbsp butter', 0.5)).toEqual({ line: '1 tbsp butter', scaled: true, hasAmount: true });
    expect(scaleLineSafely('2-3 cloves garlic', 0.5)).toEqual({ line: '2-3 cloves garlic', scaled: false, hasAmount: true });
    expect(scaleLineSafely('salt to taste', 0.5)).toEqual({ line: 'salt to taste', scaled: false, hasAmount: false });
  });
});

describe('adaptations', () => {
  it('finds common keto swaps and skips look-alikes', () => {
    expect(ketoAdaptation(['1 tbsp rice vinegar', '2 zucchini noodles', '1 cup almond flour'])).toBeNull();
    expect(ketoAdaptation(['8 oz spaghetti', '4 corn tortillas'])!.swaps).toEqual([
      { from: 'pasta', to: 'zucchini noodles' },
      { from: 'tortillas', to: 'lettuce wraps' }
    ]);
  });

  it('describes itself and adapts lines without a carb figure', () => {
    expect(adaptationSummary(beefAdapted.adaptation!)).toBe(
      'Adaptation: swap the rice for cauliflower rice and leave out the sugar.'
    );
    expect(adaptIngredientLines(['2 cups jasmine rice', '1 tbsp brown sugar', '1 lb steak'], beefAdapted.adaptation!)).toEqual([
      '2 cups cauliflower rice',
      '1 lb steak'
    ]);
  });
});
