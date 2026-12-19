import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));

import { createEmptyMealPlan } from '$lib/mealplan/schema';
import {
  applySnapshotToList,
  buildGrocerySnapshot,
  dropStaleSourcesFromList,
  isManualGroceryItem,
  mergeRequirementsIntoList,
  movePantryCoveredToList,
  removeGroceryItemFromList,
  returnOverrideToPantry,
  unresolvedRecipeSources,
  type SnapshotList,
  type SnapshotListItem
} from './requirements';
import type { ConsolidationRow } from './consolidation';

function row(name: string, quantity: string, recipeId: string, occurrenceId: string): ConsolidationRow {
  return {
    ingredient: { name, quantity },
    recipeId,
    recipeTitle: recipeId,
    occurrenceId
  };
}

function emptyList(): SnapshotList {
  return {
    id: 'list-1',
    title: 'Groceries',
    items: [],
    recipeLinks: [],
    createdAt: 1,
    updatedAt: 1
  };
}

describe('buildGrocerySnapshot', () => {
  it('excludes pantry matches and keeps missing items', () => {
    const snapshot = buildGrocerySnapshot(
      [
        row('chicken breast', '1 lb', 'parm', 'mon:dinner'),
        row('rice', '1 cup', 'parm', 'mon:dinner'),
        row('broccoli', '1 head', 'parm', 'mon:dinner'),
        row('olive oil', '', 'parm', 'mon:dinner'),
        row('garlic', '3 cloves', 'parm', 'mon:dinner')
      ],
      [
        { name: 'Chicken breast', normalizedName: 'chicken breast' },
        { name: 'Rice', normalizedName: 'rice' },
        { name: 'Olive oil', normalizedName: 'olive oil' }
      ]
    );
    expect(snapshot.toBuy.map((i) => i.normalizedName).sort()).toEqual(['broccoli', 'garlic']);
    expect(snapshot.inPantry.map((i) => i.normalizedName).sort()).toEqual([
      'chicken breast',
      'olive oil',
      'rice'
    ]);
    expect(snapshot.stats).toEqual({
      totalIngredients: 5,
      pantryCoveredCount: 3,
      addedCount: 2
    });
  });

  it('honors pantry overrides', () => {
    const snapshot = buildGrocerySnapshot(
      [row('rice', '1 cup', 'a', 'mon:dinner')],
      [{ name: 'Rice', normalizedName: 'rice' }],
      { pantryOverrides: ['rice'] }
    );
    expect(snapshot.toBuy).toHaveLength(1);
    expect(snapshot.toBuy[0].pantryOverride).toBe(true);
    expect(snapshot.inPantry).toHaveLength(0);
  });
});

describe('applySnapshotToList', () => {
  it('does not double quantities when the same week is applied twice', () => {
    const snapshot = buildGrocerySnapshot(
      [
        row('chicken breast', '2', 'parm', 'mon:dinner'),
        row('chicken breast', '2', 'tacos', 'tue:dinner')
      ],
      []
    );
    const first = applySnapshotToList(emptyList(), snapshot);
    const second = applySnapshotToList(first, snapshot);
    const chicken = second.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('4');
    expect(second.items.filter((item) => item.normalizedName === 'chicken breast')).toHaveLength(1);
  });

  it('preserves manual items when the week is recalculated', () => {
    const list: SnapshotList = {
      ...emptyList(),
      items: [
        {
          id: 'manual-1',
          name: 'Paper towels',
          quantity: '1',
          category: 'other',
          checked: true,
          addedAt: 1,
          origin: 'manual'
        },
        {
          id: 'recipe-1',
          name: 'Chicken Breast',
          quantity: '2',
          category: 'meat-seafood',
          checked: true,
          addedAt: 1,
          origin: 'recipe',
          normalizedName: 'chicken breast',
          sources: [
            {
              recipeId: 'parm',
              occurrenceId: 'mon:dinner',
              quantity: '2',
              recipeTitle: 'parm'
            }
          ]
        }
      ]
    };
    const snapshot = buildGrocerySnapshot(
      [
        row('chicken breast', '2', 'parm', 'mon:dinner'),
        row('chicken breast', '2', 'tacos', 'tue:dinner')
      ],
      []
    );
    const next = applySnapshotToList(list, snapshot);
    const towels = next.items.find((item) => item.name === 'Paper towels');
    expect(towels && isManualGroceryItem(towels)).toBe(true);
    expect(towels?.checked).toBe(true);
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.id).toBe('recipe-1');
    expect(chicken?.quantity).toBe('4');
    expect(chicken?.checked).toBe(false);
  });
});

describe('checked state vs requirement changes', () => {
  function withChickenChecked(list: SnapshotList): SnapshotList {
    return {
      ...list,
      items: list.items.map((item) =>
        item.normalizedName === 'chicken breast' ? { ...item, checked: true } : item
      )
    };
  }

  it('keeps a checked item checked when the requirement is unchanged', () => {
    const snapshot = buildGrocerySnapshot([row('chicken breast', '2 lb', 'parm', 'mon:dinner')], []);
    const checked = withChickenChecked(applySnapshotToList(emptyList(), snapshot));
    const next = applySnapshotToList(checked, snapshot);
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('2 lb');
    expect(chicken?.checked).toBe(true);
  });

  it('unchecks when quantity increases', () => {
    const first = buildGrocerySnapshot([row('chicken breast', '2 lb', 'parm', 'mon:dinner')], []);
    const checked = withChickenChecked(applySnapshotToList(emptyList(), first));
    const next = applySnapshotToList(
      checked,
      buildGrocerySnapshot(
        [
          row('chicken breast', '2 lb', 'parm', 'mon:dinner'),
          row('chicken breast', '2 lb', 'tacos', 'tue:dinner')
        ],
        []
      )
    );
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('4 lb');
    expect(chicken?.checked).toBe(false);
  });

  it('unchecks when recipe sources change at the same quantity', () => {
    const first = buildGrocerySnapshot([row('chicken breast', '2 lb', 'parm', 'mon:dinner')], []);
    const checked = withChickenChecked(applySnapshotToList(emptyList(), first));
    const next = applySnapshotToList(
      checked,
      buildGrocerySnapshot([row('chicken breast', '2 lb', 'tacos', 'tue:dinner')], [])
    );
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('2 lb');
    expect(chicken?.checked).toBe(false);
  });

  it('unchecks remaining quantity after a meal is removed', () => {
    const snapshot = buildGrocerySnapshot(
      [
        row('chicken breast', '2 lb', 'parm', 'mon:dinner'),
        row('chicken breast', '2 lb', 'tacos', 'tue:dinner')
      ],
      []
    );
    const list = applySnapshotToList(emptyList(), snapshot);
    const checked = {
      ...list,
      items: list.items.map((item) =>
        item.normalizedName === 'chicken breast' ? { ...item, checked: true } : item
      )
    };
    const plan = createEmptyMealPlan('2026-W29');
    plan.days.tue = {
      slots: {
        dinner: { type: 'recipe', a: 'tacos', title: 'Chicken Tacos' }
      }
    };
    const next = dropStaleSourcesFromList(checked, plan);
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('2 lb');
    expect(chicken?.checked).toBe(false);
  });
});

describe('unresolved recipe sources', () => {
  it('retains unresolved recipes on the generated list and retry rebuilds without duplicating', () => {
    const occurrences = [
      { a: 'parm', title: 'Chicken Parm' },
      { a: 'tacos', title: 'Chicken Tacos' }
    ];
    const unresolved = unresolvedRecipeSources(occurrences, ['parm']);
    expect(unresolved).toEqual([{ a: 'tacos', title: 'Chicken Tacos' }]);

    const partial = buildGrocerySnapshot([row('chicken breast', '2 lb', 'parm', 'mon:dinner')], [], {
      unresolvedRecipes: unresolved,
      sourceWeekId: '2026-W29'
    });
    expect(partial.toBuy).toHaveLength(1);
    expect(partial.unresolvedRecipes).toEqual([{ a: 'tacos', title: 'Chicken Tacos' }]);

    const list = applySnapshotToList(emptyList(), partial);
    expect(list.unresolvedRecipes).toHaveLength(1);
    expect(list.items.filter((item) => item.normalizedName === 'chicken breast')).toHaveLength(1);

    const resolved = buildGrocerySnapshot(
      [
        row('chicken breast', '2 lb', 'parm', 'mon:dinner'),
        row('chicken breast', '2 lb', 'tacos', 'tue:dinner')
      ],
      [],
      { sourceWeekId: '2026-W29', unresolvedRecipes: [] }
    );
    const retried = applySnapshotToList(list, resolved);
    expect(retried.unresolvedRecipes).toBeUndefined();
    const chicken = retried.items.filter((item) => item.normalizedName === 'chicken breast');
    expect(chicken).toHaveLength(1);
    expect(chicken[0].quantity).toBe('4 lb');
  });

  it('drops unresolved recipes that are no longer on the meal plan', () => {
    const list = applySnapshotToList(
      emptyList(),
      buildGrocerySnapshot([row('chicken breast', '2 lb', 'parm', 'mon:dinner')], [], {
        unresolvedRecipes: [{ a: 'tacos', title: 'Chicken Tacos' }]
      })
    );
    const plan = createEmptyMealPlan('2026-W29');
    plan.days.mon = {
      slots: {
        dinner: { type: 'recipe', a: 'parm', title: 'Chicken Parm' }
      }
    };
    const next = dropStaleSourcesFromList(list, plan);
    expect(next.unresolvedRecipes).toBeUndefined();
  });
});

describe('pantry override reversal', () => {
  it('includes after I still need this, excludes after I have this, and stays excluded on rebuild', () => {
    const pantry = [{ name: 'Olive oil', normalizedName: 'olive oil' }];
    const oliveRow = row('olive oil', '', 'parm', 'mon:dinner');

    const initial = applySnapshotToList(emptyList(), buildGrocerySnapshot([oliveRow], pantry));
    expect(initial.items).toHaveLength(0);
    expect(initial.pantryCovered?.map((item) => item.normalizedName)).toEqual(['olive oil']);

    const overridden = movePantryCoveredToList(initial, 0);
    expect(overridden.added?.pantryOverride).toBe(true);
    expect(overridden.list.items).toHaveLength(1);
    expect(overridden.list.pantryCovered).toBeUndefined();
    expect(overridden.list.pantryOverrides).toEqual(['olive oil']);

    const included = applySnapshotToList(
      overridden.list,
      buildGrocerySnapshot([oliveRow], pantry, { pantryOverrides: overridden.list.pantryOverrides })
    );
    expect(included.items).toHaveLength(1);
    expect(included.items[0].pantryOverride).toBe(true);
    expect(included.pantryOverrides).toEqual(['olive oil']);

    const reversed = returnOverrideToPantry(included, included.items[0].id);
    expect(reversed.items).toHaveLength(0);
    expect(reversed.pantryCovered?.map((item) => item.normalizedName)).toEqual(['olive oil']);
    expect(reversed.pantryOverrides).toBeUndefined();

    const rebuilt = applySnapshotToList(
      reversed,
      buildGrocerySnapshot([oliveRow], pantry, { pantryOverrides: reversed.pantryOverrides })
    );
    expect(rebuilt.items).toHaveLength(0);
    expect(rebuilt.pantryCovered?.map((item) => item.normalizedName)).toEqual(['olive oil']);
    expect(rebuilt.pantryOverrides).toBeUndefined();
  });

  it('does not resurrect an override after the grocery item is removed', () => {
    const pantry = [{ name: 'Olive oil', normalizedName: 'olive oil' }];
    const oliveRow = row('olive oil', '', 'parm', 'mon:dinner');
    const initial = applySnapshotToList(emptyList(), buildGrocerySnapshot([oliveRow], pantry));
    const overridden = movePantryCoveredToList(initial, 0);
    const removed = removeGroceryItemFromList(overridden.list, overridden.added!.id);
    expect(removed.items).toHaveLength(0);
    expect(removed.pantryOverrides).toBeUndefined();

    const rebuilt = applySnapshotToList(
      removed,
      buildGrocerySnapshot([oliveRow], pantry, { pantryOverrides: removed.pantryOverrides })
    );
    expect(rebuilt.items).toHaveLength(0);
    expect(rebuilt.pantryCovered?.map((item) => item.normalizedName)).toEqual(['olive oil']);
  });
});

describe('dropStaleSourcesFromList', () => {
  it('recalculates remaining quantities when a meal is removed', () => {
    const snapshot = buildGrocerySnapshot(
      [
        row('chicken breast', '2', 'parm', 'mon:dinner'),
        row('chicken breast', '2', 'tacos', 'tue:dinner')
      ],
      []
    );
    const list = applySnapshotToList(emptyList(), snapshot);
    const plan = createEmptyMealPlan('2026-W29');
    plan.days.tue = {
      slots: {
        dinner: { type: 'recipe', a: 'tacos', title: 'Chicken Tacos' }
      }
    };

    const next = dropStaleSourcesFromList(list, plan);
    const chicken = next.items.find((item) => item.normalizedName === 'chicken breast');
    expect(chicken?.quantity).toBe('2');
    expect(chicken?.sources).toHaveLength(1);
    expect(chicken?.sources?.[0].recipeId).toBe('tacos');
  });

  it('removes a grocery item when no recipes still need it', () => {
    const snapshot = buildGrocerySnapshot(
      [row('broccoli', '1 head', 'parm', 'mon:dinner')],
      []
    );
    const list = applySnapshotToList(emptyList(), snapshot);
    const next = dropStaleSourcesFromList(list, createEmptyMealPlan('2026-W29'));
    expect(next.items).toHaveLength(0);
  });
});

describe('mergeRequirementsIntoList', () => {
  function flour(id: string, quantity: string, extra: Partial<SnapshotListItem> = {}): SnapshotListItem {
    return {
      id,
      name: 'Flour',
      quantity,
      category: 'pantry',
      checked: false,
      recipeId: 'bread',
      addedAt: 1,
      origin: 'recipe',
      ...extra
    };
  }

  function sourced(id: string, quantity: string, recipeId: string): SnapshotListItem {
    return flour(id, quantity, {
      recipeId,
      normalizedName: 'flour',
      sources: [{ recipeId, occurrenceId: `recipe:${recipeId}`, quantity }]
    });
  }

  function add(list: SnapshotList, name: string, quantity: string, recipeId: string): SnapshotList {
    const snapshot = buildGrocerySnapshot([row(name, quantity, recipeId, `recipe:${recipeId}`)], []);
    return mergeRequirementsIntoList(list, snapshot.toBuy, snapshot.inPantry);
  }

  function quantities(list: SnapshotList, name = 'flour'): string[] {
    return list.items.filter((i) => i.name.toLowerCase() === name).map((i) => i.quantity);
  }

  it('gives a new recipe its own row and combines the next recipe into it', () => {
    const stripped = flour('x', '5 cups', { origin: undefined });
    const one = add({ ...emptyList(), items: [stripped] }, 'flour', '1 cup', 'cake');
    expect(quantities(one)).toEqual(['5 cups', '1 cup']);
    const two = add(one, 'flour', '2 cups', 'pizza');
    expect(quantities(two)).toEqual(['5 cups', '3 cups']);
    expect(two.items[0]).toEqual(stripped);
  });

  it('keeps two same-name rows without sources through matching and unrelated adds', () => {
    const rows = [
      flour('x', '3 cups', { checked: true }),
      flour('y', '1 cup', { recipeId: 'cake' })
    ];
    const start: SnapshotList = { ...emptyList(), items: rows };

    const matching = add(start, 'flour', '2 cups', 'pizza');
    expect(quantities(matching)).toEqual(['3 cups', '1 cup', '2 cups']);

    const unrelated = add(matching, 'salt', '1 tsp', 'soup');
    expect(quantities(unrelated)).toEqual(['3 cups', '1 cup', '2 cups']);
    expect(quantities(unrelated, 'salt')).toEqual(['1 tsp']);

    const second = add(unrelated, 'flour', '4 cups', 'pasta');
    expect(quantities(second)).toEqual(['3 cups', '1 cup', '6 cups']);

    // The original rows are unchanged, including the tick.
    expect(second.items.slice(0, 2)).toEqual(rows);
    expect(new Set(second.items.map((i) => i.id)).size).toBe(second.items.length);
  });

  it('keeps both rows when an unrelated recipe is added first', () => {
    const items = [flour('x', '3 cups'), flour('y', '1 cup')];
    const next = add({ ...emptyList(), items }, 'salt', '1 tsp', 'soup');
    expect(next.items.slice(0, 2)).toEqual(items);
  });

  it('adds to the row with sources and leaves the one without alone', () => {
    const items = [sourced('y', '1 cup', 'cake'), flour('x', '5 cups')];
    const next = add({ ...emptyList(), items }, 'flour', '2 cups', 'pizza');
    expect(next.items.map((i) => [i.id, i.quantity])).toEqual([
      ['y', '3 cups'],
      ['x', '5 cups']
    ]);
  });

  it('updates a re-added recipe in the row that already holds it', () => {
    const items = [sourced('x', '3 cups', 'bread'), sourced('y', '1 cup', 'cake')];
    const next = add({ ...emptyList(), items }, 'flour', '2 cups', 'cake');
    expect(next.items.map((i) => [i.id, i.quantity])).toEqual([
      ['x', '3 cups'],
      ['y', '2 cups']
    ]);
  });

  it('still combines recipes on one row and does not double a repeat add', () => {
    const one = add(emptyList(), 'flour', '3 cups', 'bread');
    const two = add(one, 'flour', '1 cup', 'cake');
    expect(quantities(two)).toEqual(['4 cups']);
    expect(quantities(add(two, 'flour', '1 cup', 'cake'))).toEqual(['4 cups']);
  });

  it('returns the new row when a covered item moves onto a list with a same-name row', () => {
    const covered = buildGrocerySnapshot(
      [row('flour', '1 cup', 'cake', 'recipe:cake')],
      [{ name: 'Flour', normalizedName: 'flour' }]
    ).inPantry;
    const { list, added } = movePantryCoveredToList(
      { ...emptyList(), items: [flour('x', '3 cups')], pantryCovered: covered },
      0
    );
    expect(quantities(list)).toEqual(['3 cups', '1 cup']);
    expect(added?.id).not.toBe('x');
    expect(added?.quantity).toBe('1 cup');
  });
});
