/**
 * Fields another app, or a newer version of this one, saved on a grocery list.
 * They stay on the object they came from and are saved back unchanged
 * (docs/grocery-contract.md, rule 3).
 */

const LIST = [
  'id',
  'title',
  'items',
  'recipeLinks',
  'notes',
  'pantryCovered',
  'pantryOverrides',
  'sourceWeekId',
  'stats',
  'unresolvedRecipes',
  'createdAt',
  'updatedAt'
];
const ITEM = [
  'id',
  'name',
  'quantity',
  'category',
  'checked',
  'recipeId',
  'addedAt',
  'normalizedName',
  'unit',
  'origin',
  'sources',
  'pantryOverride'
];
const SOURCE = ['recipeId', 'recipeTitle', 'occurrenceId', 'quantity', 'originalName'];
/** `amount` is worked out again from the quantity, so an old one isn't kept. */
const PANTRY_COVERED = [
  'name',
  'quantity',
  'recipeId',
  'normalizedName',
  'unit',
  'category',
  'sources',
  'amount'
];

const KNOWN = {
  list: new Set(LIST),
  item: new Set(ITEM),
  source: new Set(SOURCE),
  pantryCovered: new Set(PANTRY_COVERED)
};

/** The fields of `value` that this version doesn't know. */
export function unknownFields(
  level: keyof typeof KNOWN,
  value: object | undefined
): Record<string, unknown> {
  if (!value) return {};
  return Object.fromEntries(Object.entries(value).filter(([key]) => !KNOWN[level].has(key)));
}
