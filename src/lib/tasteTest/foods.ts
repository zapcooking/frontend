/**
 * Which foods a cook named, and which of a recipe's ingredients they match. Pure: word
 * lists only, no AI. It decides what comes first and never checks allergies or diets:
 * if a message may rule a food out, nothing is matched, rather than guessing which.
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

// Phrases with a "no" in them that don't rule out a food.
const HARMLESS = new RegExp(
  '\\b(?:not sure (?:what|how|if|which)|not too (?:spicy|hot|heavy|sweet|salty|long|hard|complicated)|' +
    "no (?:idea|clue|time|more than|longer than)|don't know (?:what|how|which)|" +
    "don't have (?:much|a lot of|any|enough) time|free[- ]range|feel free)\\b",
  'giu'
);
/**
 * An allergy, a reaction, a diet, or anything that may rule a food out. Wide on purpose:
 * missing a match is fine, and showing an allergen as wanted isn't.
 */
const RULES_OUT = new RegExp(
  [
    // Any "no" that's left. Apostrophes are often missed out.
    "\\b(?:no|not|non|none|never|nothing|neither|nor|without|w/o|cannot|zero)\\b|n't\\b",
    '\\b(?:do|does|did|ca|wo|is|are|should|would|could|have|has)nt\\b|\\bfree\\b',
    // Allergies and reactions, also misspelled.
    'al+[eu]rg|al+ergi|intoleran|sensitiv|c(?:o)?eliac|anaph|epi-?pen|histamine|\\breact',
    '\\b(?:hives?|rash|rashes|itch\\w*|swell\\w*|swollen|sick|ill|vomit\\w*|nause\\w*|bloat\\w*|cramps?|migraines?|hurts?|hospital|doctor|fodmap|ibs)\\b',
    '\\b(?:trouble|problems?|issues?) with\\b|\\bdisagrees?\\b|\\bupsets?\\b',
    // Avoiding, disliking, leaving out.
    '\\bavoid|\\b(?:stay\\w*|keep\\w*|steer\\w*|kept) (?:away|clear|off)\\b|\\boff[- ]limits\\b',
    '\\b(?:hates?|hated|dislikes?|despises?|loathes?|refuses?|skip\\w*|omit\\w*|exclud\\w*|except|minus|instead|besides|lacks?|lacking)\\b',
    '\\b(?:rather|other) than\\b|\\b(?:sick|tired|bored) of\\b|\\b(?:any|every)thing but\\b|\\ball but\\b',
    '\\b(?:leav\\w*|left|cut\\w*) (?:\\w+ ){0,3}out\\b|\\bout of\\b|\\bhold the\\b',
    '\\b(?:g[ai]v\\w*|quit\\w*|stop\\w*) (?:up|eating)\\b|\\bquit\\b|\\banymore\\b|\\bban(?:ned|s)?\\b|\\bforbid',
    '\\b(?:vegans?|vegetarians?|veggie|pescatarians?|plant[- ]based|keto|paleo|kosher|halal|diets?|dietary|pregnan\\w*)\\b'
  ].join('|'),
  'iu'
);

/** May this message rule out a food? Then no food in the conversation is matched at all. */
export const mayRuleOutFood = (message: string): boolean =>
  RULES_OUT.test(message.replace(/[’‘`´]/g, "'").replace(HARMLESS, ' '));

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

/** The foods a message asks for. None if it may rule one out. `extra`: from `foodsInRecipes`. */
export const namedFoods = (message: string, extra: ReadonlySet<string> = new Set()): NamedFood[] =>
  mayRuleOutFood(message) ? [] : scan(message, extra);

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
