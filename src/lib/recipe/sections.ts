/**
 * The parts of a recipe's markdown that are shown as interactive lists:
 * the ingredients and the directions. Shared by the recipe page and the
 * Go live recipe panel, so both read a recipe the same way.
 */
import { extractAndGroupDirections, partName, type DirectionPhase } from '$lib/recipeValidator';

const INGREDIENTS_SECTION = /## Ingredients\s*\n([\s\S]*?)(?=\n## |$)/i;

/**
 * The markdown before the `## Directions` heading (all of it when there is
 * no such heading). Ingredients always sit in this part.
 */
export function markdownBeforeDirections(content: string): string {
  const at = content.indexOf('## Directions');
  return at === -1 ? content : content.slice(0, at);
}

/** Ingredients the cook put under one name. Those before the first name have none. */
export interface IngredientPart {
  name?: string;
  items: string[];
}

/**
 * The ingredients of a `## Ingredients` section, as the recipe page shows them: list
 * markers removed and blank lines skipped. Empty when there is no such section.
 */
export function ingredientParts(markdown: string): IngredientPart[] {
  const match = markdown.match(INGREDIENTS_SECTION);
  if (!match) return [];
  const parts: IngredientPart[] = [{ items: [] }];
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim();
    const name = partName(trimmed);
    const { items } = parts[parts.length - 1];
    if (trimmed.startsWith('- ')) items.push(trimmed.substring(2).trim());
    else if (trimmed.startsWith('* ')) items.push(trimmed.substring(2).trim());
    else if (name) parts.push({ name, items: [] });
    // "#10 can" is an ingredient, not a heading.
    else if (trimmed && !/^#(?!\d)/.test(trimmed)) items.push(trimmed);
  }
  return parts.filter((part) => part.name || part.items.length);
}

/** The ingredients without the names of parts. */
export const extractIngredientItems = (markdown: string): string[] =>
  ingredientParts(markdown).flatMap((part) => part.items);

/** Remove the `## Ingredients` section from a chunk of markdown. */
export function withoutIngredientsSection(markdown: string): string {
  return markdown.replace(INGREDIENTS_SECTION, '').trim();
}

export interface RecipeSections {
  ingredients: string[];
  /** The same ones, under the names the cook gave. */
  ingredientParts: IngredientPart[];
  directions: DirectionPhase[];
}

/** Ingredients and directions of a recipe's markdown. */
export function recipeSections(content: string): RecipeSections {
  const parts = ingredientParts(markdownBeforeDirections(content));
  return {
    ingredients: parts.flatMap((part) => part.items),
    ingredientParts: parts,
    directions: extractAndGroupDirections(content).directions
  };
}
