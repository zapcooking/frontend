/**
 * Separate approvals: meal-plan updates (open slots only, existing meals
 * kept, adaptation noted on the day) and grocery additions (drafted
 * dinners only, adaptations swapped, pantry items left off).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
import { A, weekWithWednesdayDinner } from '../../../test/fixtures/ketoDinnerDraft';
import { buildGrocerySnapshot } from '$lib/grocery/requirements';
import { draftGroceryRows, groceryOccurrenceId, notesWithAdaptation, placeableMeals } from './approval';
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
    const rows = draftGroceryRows([salmon, beefAdapted], lines, weekWithWednesdayDinner());
    const names = rows.map((r) => r.ingredient.name.toLowerCase());
    expect(names).toContain('salmon fillets');
    expect(names.some((n) => n.includes('cauliflower rice'))).toBe(true);
    expect(names.some((n) => /\bjasmine rice\b/.test(n) && !n.includes('cauliflower'))).toBe(false);
    expect(names.some((n) => n.includes('sugar'))).toBe(false);
    expect(new Set(rows.map((r) => r.recipeId))).toEqual(new Set([A.S1, A.C2]));
  });

  it('keeps pantry items off the list, as Add Week to Grocery List does', () => {
    const rows = draftGroceryRows([salmon], lines, null);
    const snap = buildGrocerySnapshot(rows, [
      { name: 'Butter', normalizedName: 'butter', isStaple: true },
      { name: 'Garlic', normalizedName: 'garlic', isStaple: true }
    ]);
    expect(snap.toBuy.map((r) => r.normalizedName)).not.toContain('butter');
    expect(snap.inPantry.map((r) => r.normalizedName)).toContain('butter');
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
