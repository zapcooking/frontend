/**
 * Total prep + cook minutes for a recipe: each part from its event tag
 * (`prep_time` / `cook_time`), else from the "Details" section of its
 * markdown. `null` when unknown: an unknown time is never counted.
 */
import { totalActiveMinutes } from '$lib/mealplan/generation';
import { parseMarkdownForEditing } from '$lib/recipeValidator';

export function recipeTotalMinutes(recipe: {
  tags?: string[][];
  prepTime?: string;
  cookTime?: string;
  content?: string;
}): number | null {
  const tag = (name: string) => recipe.tags?.find((t) => t[0] === name)?.[1];
  let prep = recipe.prepTime || tag('prep_time') || undefined;
  let cook = recipe.cookTime || tag('cook_time') || undefined;
  // Fill whichever part the tags don't have from the Details section, so a
  // prep-only tag can't hide a long cook time written in the recipe.
  if ((!prep || !cook) && recipe.content) {
    try {
      const info = parseMarkdownForEditing(recipe.content).information;
      prep = prep || info?.prepTime || undefined;
      cook = cook || info?.cookTime || undefined;
    } catch {
      // unreadable markdown: use what the tags had
    }
  }
  return totalActiveMinutes(prep, cook);
}
