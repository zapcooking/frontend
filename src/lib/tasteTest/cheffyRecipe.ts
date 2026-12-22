/**
 * Cheffy's own recipe as grocery items. It has no address, so its items are saved like ones
 * typed by hand: a name and an amount, and no recipe link (docs/grocery-contract.md).
 */
import { extractIngredientItems, markdownBeforeDirections } from '$lib/recipe/sections';
import { parseIngredient } from '$lib/utils/ingredientParser';

export interface TypedRecipe {
  title: string;
  items: Array<{ name: string; quantity: string }>;
}

const plain = (text: string) =>
  text
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export function cheffyRecipeItems(content: string): TypedRecipe {
  const title = plain(content.match(/^#\s+(.+?)\s*$/m)?.[1] ?? '') || 'Recipe';
  const lines = extractIngredientItems(markdownBeforeDirections(content));
  // Cheffy writes "- **For the pasta**" above a part's ingredients. If most lines are bold, that's
  // just how the ingredients are written.
  const isBold = (line: string) => /^\s*(?:\*\*|__)[^*_\d½⅓⅔¼¾⅛]+(?:\*\*|__)\s*$/.test(line);
  const boldIsHeading = lines.filter(isBold).length * 2 < lines.length;
  const items = lines
    .filter((line) => !(boldIsHeading && isBold(line)))
    .map(plain)
    // "For the sauce:" is a heading.
    .filter((line) => line && !line.endsWith(':'))
    .map((line) => {
      const { name, quantity } = parseIngredient(line);
      // "1 to 2 tbsp oil" isn't 1 of "to 2 tbsp oil": keep a range as it was written.
      return /^(?:to|or|[-–—])\s*[\d½⅓⅔¼¾⅛]/i.test(name)
        ? { name: line, quantity: '' }
        : { name, quantity };
    });
  return { title, items };
}
