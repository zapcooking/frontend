/**
 * Total prep + cook minutes for a recipe, from its event tags
 * (`prep_time` / `cook_time`) or, failing that, the "Details" section of
 * its markdown. `null` when unknown: an unknown time is never counted.
 */
import { totalActiveMinutes } from '$lib/mealplan/generation';
import { parseMarkdownForEditing } from '$lib/parser';

export function recipeTotalMinutes(recipe: {
  tags?: string[][];
  prepTime?: string;
  cookTime?: string;
  content?: string;
}): number | null {
  const tag = (name: string) => recipe.tags?.find((t) => t[0] === name)?.[1];
  const fromTags = totalActiveMinutes(
    recipe.prepTime ?? tag('prep_time'),
    recipe.cookTime ?? tag('cook_time')
  );
  if (fromTags != null) return fromTags;
  if (!recipe.content) return null;
  try {
    const info = parseMarkdownForEditing(recipe.content).information;
    return totalActiveMinutes(info?.prepTime || undefined, info?.cookTime || undefined);
  } catch {
    return null;
  }
}
