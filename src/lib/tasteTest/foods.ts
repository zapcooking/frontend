/**
 * Which foods a cook named, and which of a recipe's ingredients they match. Pure: word
 * lists only, no AI. It decides what comes first and never checks allergies or diets,
 * so when a sentence is unclear, a food is left out rather than guessed.
 */
import { extractIngredientItems, markdownBeforeDirections } from '$lib/recipe/sections';
import { PANTRY_KEYWORDS } from '$lib/pantry/categories';
import { singularizeToken } from '$lib/pantry/normalization';
import { parseIngredient } from '$lib/utils/ingredientParser';

export interface NamedFood {
  /** One word or a short phrase, singular, for comparing. */
  key: string;
  /** As the cook wrote it. */
  label: string;
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^\p{L}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
const singular = (text: string) => words(text).map(singularizeToken).join(' ');
const list = (text: string) => text.trim().split(/\s+/);

/** In the pantry's list, but not the name of one food. */
const TOO_GENERAL = new Set(
  list(
    'frozen canned jarred herb fruit vegetable spice seasoning roll dressing marinade sprinkle shortening'
  )
);
const KNOWN = new Set(
  PANTRY_KEYWORDS.map(singular).filter(
    (k) => k && !TOO_GENERAL.has(k) && !/^(?:can|jar) of$/.test(k)
  )
);
const LONGEST = Math.max(...[...KNOWN].map((k) => k.split(' ').length));

/** Words that end an ingredient line, or fill a request, without being a food. */
const NOT_FOOD = new Set(
  list(`
  a about after again all also am an and any anything are around as at away bag batch be been big bit
  bite block bottle bowl box breast bunch but by can chop chunk clean cold cook could cube cup cut
  day delicious desired dish do don't drumstick each easy else enough everyone everything family
  feed few fillet filet for fresh friend from fun garnish get give go good got great guest had half
  handful has have healthy heat help hot hour how hungry i i'd i'll i'm i've ice idea if in is it item
  jar just kid kitchen large later leaf leftover leg less let light like little loin long lot low lunch
  made make making max maybe me meal medium might mince minute mix more my natural need needed nice
  night no not of off ok old on one only open optional or other our out over pack package pan part
  people person piece plain please portion pot preferably quick quickly ready really recipe rest room
  rub same serve serving shell simple skin slice small so some something spoon stick store strip stuff
  such sweet table taste temperature tenderloin than that the them then there these they thigh thing
  think this those time tin to today together tomorrow tonight too topping total try two under up us
  use using very want warm water way we week weekend weeknight well what when which who will wing
  with without work would you your breakfast brunch dessert dinner supper snack side main course
  spicy tasty comfort food choice style size color low-carb carb protein fat calorie`).map(
    singularizeToken
  )
);

/** "Chicken stock" isn't chicken, and "coconut milk" isn't milk. */
const MADE_FROM = new Set(
  list(`stock broth bouillon powder sauce oil vinegar paste flour milk butter seasoning extract syrup
  starch cube noodle tortilla cracker chip cream soup mix bread vermicelli`).map(singularizeToken)
);
const ANOTHER_FOOD: Record<string, string[]> = {
  milk: ['coconut', 'almond', 'oat', 'soy', 'rice', 'condensed'],
  butter: ['peanut', 'almond', 'cocoa', 'apple', 'nut', 'cashew'],
  potato: ['sweet'],
  cream: ['ice', 'sour', 'coconut'],
  pepper: ['black', 'white', 'cayenne'],
  bean: ['vanilla', 'coffee', 'cocoa'],
  apple: ['pine'],
  squash: ['lemon']
};
/** Recipes name the kind; cooks often don't. */
const KINDS: Record<string, string[]> = {
  fish: list('salmon tuna cod tilapia trout halibut haddock mackerel snapper sardine anchovy'),
  seafood: list('shrimp prawn crab lobster scallop clam mussel oyster salmon tuna cod squid'),
  pasta: list('spaghetti penne linguine fettuccine macaroni rigatoni tagliatelle orzo lasagna'),
  cheese: list('parmesan cheddar mozzarella feta ricotta halloumi paneer gruyere')
};
for (const kinds of Object.values(KINDS)) kinds.forEach((k, i) => (kinds[i] = singularizeToken(k)));

/** Plain names of the ingredients, singular. For "butter or oil", only the first. */
export function ingredientKeys(content: string): string[] {
  return extractIngredientItems(markdownBeforeDirections(content))
    .map((line) => parseIngredient(line.replace(/[*_]/g, '').replace(/\([^)]*\)/g, ' ')).name)
    .map((name) => singular(name.split(/,|\s+or\s+/i)[0]))
    .filter(Boolean);
}

/** Foods the recipes use that aren't in our list: the last word of a short ingredient name. */
export function foodsInRecipes(ingredients: Iterable<string>): Set<string> {
  const found = new Set<string>();
  for (const name of ingredients) {
    const parts = name.split(' ');
    const last = parts[parts.length - 1];
    if (parts.length <= 3 && last.length > 2 && !NOT_FOOD.has(last)) found.add(last);
  }
  return found;
}

// "no mushrooms", "allergic to nuts, dairy or eggs". Runs to the end of the sentence, or to where
// the cook clearly turns to something else. "Not sure" and "no time" don't rule out a food.
const TURN =
  "(?:\\bbut\\b|\\bhowever\\b|[,;–—]\\s*(?:and\\s+)?(?:something|maybe|just|i|i've|i'm|we|we've|use|using|make|so|let's|what|can|how)\\b)";
const AVOIDED = new RegExp(
  '\\b(?:without|avoid(?:ing)?|allergic to|allerg(?:y|ies) to|intolerant to|hates?|dislikes?|skip|except|instead of|out of|free of|' +
    'no(?! idea| clue| problem| time| matter| more than| longer than)|' +
    'not(?! sure| certain| too| very| much| only| long)|' +
    "(?:don't|doesn't|do not|does not|didn't|can't|cannot|can not|won't)(?! know| mind| care| have (?:much|a lot|lots|long|time|any time|any idea))|" +
    `nothing with)\\b(?:(?!${TURN})[^.!?\\n])*`,
  'giu'
);
const FREE_FROM = /\b[\p{L}]+(?:\s*-\s*|\s+)free\b/giu;

function scan(text: string, extra: ReadonlySet<string>): NamedFood[] {
  const written = words(text);
  const keys = written.map(singularizeToken);
  const out: NamedFood[] = [];
  for (let i = 0; i < keys.length; i++) {
    for (let n = Math.min(LONGEST, keys.length - i); n > 0; n--) {
      const key = keys.slice(i, i + n).join(' ');
      const isFood =
        KNOWN.has(key) || (n === 1 && !NOT_FOOD.has(key) && (key in KINDS || extra.has(key)));
      if (!isFood) continue;
      if (!out.some((f) => f.key === key)) {
        out.push({ key, label: written.slice(i, i + n).join(' ') });
      }
      i += n - 1;
      break;
    }
  }
  return out;
}

/** The foods asked for, and the ones the cook doesn't want. `extra`: from `foodsInRecipes`. */
export function namedFoods(
  message: string,
  extra: ReadonlySet<string> = new Set()
): { wanted: NamedFood[]; avoided: Set<string> } {
  const unwanted: string[] = [];
  const cut = (part: string) => {
    unwanted.push(part.replace(/\bfree\b/gi, ' '));
    return ' . ';
  };
  const text = message.replace(/[’`]/g, "'").replace(FREE_FROM, cut).replace(AVOIDED, cut);
  const avoided = new Set(scan(unwanted.join(' . '), extra).map((f) => f.key));
  return { wanted: scan(text, extra).filter((f) => !avoided.has(f.key)), avoided };
}

function hasFood(ingredient: string, key: string): boolean {
  const have = ingredient.split(' ');
  const want = key.split(' ');
  return have.some(
    (_, i) =>
      want.every((w, j) => have[i + j] === w) &&
      !MADE_FROM.has(have[i + want.length]) &&
      !ANOTHER_FOOD[key]?.includes(have[i - 1])
  );
}

/** Which of these foods the recipe's ingredients include, as words to show. */
export function matchingFoods(ingredients: readonly string[], foods: readonly NamedFood[]) {
  return foods.flatMap(({ key, label }) => {
    if (ingredients.some((name) => hasFood(name, key))) return [label];
    const kind = KINDS[key]?.find((k) => ingredients.some((name) => hasFood(name, k)));
    return kind ? [kind] : [];
  });
}
