/** Between a saved list and the shape the grocery rules work on. */
import type { GroceryItem, GroceryList } from '$lib/services/groceryService';
import { canonicalizeGroceryCategory } from './categories';
import { groceryConsolidationKey } from './consolidation';
import type { SnapshotList } from './requirements';
import { unknownFields } from './unknownFields';

export function toSnapshot(list: GroceryList): SnapshotList {
  return {
    ...list,
    pantryCovered: list.pantryCovered?.map((item) => ({
      ...unknownFields('pantryCovered', item),
      name: item.name,
      quantity: item.quantity,
      normalizedName: item.normalizedName || groceryConsolidationKey(item.name),
      category: canonicalizeGroceryCategory(item.category, item.name),
      unit: item.unit,
      sources:
        item.sources ||
        (item.recipeId
          ? [
              {
                recipeId: item.recipeId,
                occurrenceId: `recipe:${item.recipeId}`,
                quantity: item.quantity,
                originalName: item.name
              }
            ]
          : [])
    }))
  };
}

export function fromSnapshot(snapshot: SnapshotList, previous: GroceryList): GroceryList {
  return {
    ...previous,
    ...snapshot,
    items: snapshot.items as GroceryItem[],
    recipeLinks: snapshot.recipeLinks,
    pantryCovered: snapshot.pantryCovered,
    pantryOverrides: snapshot.pantryOverrides,
    sourceWeekId: snapshot.sourceWeekId,
    stats: snapshot.stats,
    unresolvedRecipes: snapshot.unresolvedRecipes,
    updatedAt: snapshot.updatedAt
  };
}
