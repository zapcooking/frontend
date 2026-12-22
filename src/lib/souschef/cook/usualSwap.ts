/**
 * Sous Chef's reminder beside an ingredient the cook usually swaps
 * ("Swaps I always make"). A note only: the recipe, amounts, steps and
 * grocery list don't change. When a line isn't clear, there is no note.
 */

import { ingredientKey, type UsualSwap } from '$lib/kitchenProfile/swaps';
import { parseIngredient } from '$lib/utils/ingredientParser';

// Words that say how to prepare or measure an ingredient, not which one it is.
// "milk, warmed" is milk; "milk, evaporated" and "milk (coconut)" aren't.
const PREP =
  '(?:(?:finely|roughly|coarsely|thinly|lightly|freshly|well) )?(?:diced|chopped|minced|sliced|cubed|grated|shredded|melted|softened|sifted|peeled|packed|warmed|heated|scalded|chilled|beaten|whisked|rinsed|drained|trimmed|halved|quartered|crushed|mashed|toasted|crumbled|divided|cut|warm|cold|optional|(?:at )?room temp(?:erature)?|to taste|as needed)';
const UNIT =
  '(?:cups?|tablespoons?|tbsp|teaspoons?|tsp|fl oz|ounces?|oz|pounds?|lbs?|grams?|g|kg|milliliters?|ml|liters?|l|quarts?|pints?|sticks?|cans?|jars?|packages?|cloves?|pieces?|slices?)';
const AMOUNT = `(?:about |approx\\.? |~ ?)?[\\d½⅓⅔¼¾⅛⅜⅝⅞][\\d½⅓⅔¼¾⅛⅜⅝⅞ ./-]*${UNIT}?\\.?`;
/** In brackets, nothing may be left over: "(1 cup)" is an amount, "(1 cup coconut)" isn't. */
const BRACKET_NOTE = new RegExp(
  `^(?:${AMOUNT}|${PREP})(?:(?:,| and| or| ?/)? ?(?:${AMOUNT}|${PREP}))*$`
);
/** After a comma, more words may follow: "warmed to 110°F", "plus more for brushing". */
const COMMA_NOTE = new RegExp(`^(?:${AMOUNT}$|(?:${PREP}|for|plus|or (?:more|less))\\b)`);

/** The whole ingredient named by a recipe line, ready to compare, or '' when it isn't clear. */
function lineIngredientKey(line: string): string {
  let text = line.replace(/\*+/g, '');
  let unclear = false;
  text = text.replace(/\s*\(([^)]*)\)/g, (_all, inside: string) => {
    if (!BRACKET_NOTE.test(inside.trim().toLowerCase())) unclear = true;
    return '';
  });
  const comma = text.indexOf(',');
  if (comma > 0) {
    if (
      !COMMA_NOTE.test(
        text
          .slice(comma + 1)
          .trim()
          .toLowerCase()
      )
    )
      unclear = true;
    text = text.slice(0, comma);
  }
  if (unclear) return '';
  return ingredientKey(parseIngredient(text).name.replace(/^of\s+/i, ''));
}

/** The saved swap for this ingredient line, matching the whole name only. */
export function usualSwapFor(line: string, swaps: readonly UsualSwap[]): UsualSwap | null {
  if (!swaps.length) return null;
  const key = lineIngredientKey(line);
  return key ? (swaps.find((s) => ingredientKey(s.from) === key) ?? null) : null;
}

export function usualSwapNote(s: UsualSwap): string {
  return `You usually use ${s.to}.`;
}
