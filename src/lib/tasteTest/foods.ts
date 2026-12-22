/**
 * Which foods a cook named, and which of a recipe's ingredients they match. Pure: word
 * lists only, no AI. It decides what comes first and never checks allergies or diets:
 * unless everything the cook wrote is a plain request, nothing is matched.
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

/**
 * The words of a plain request. With any other word, no food is matched: the cook may be
 * saying anything about it. Don't add words that could turn a food down ("only", "less",
 * "off", "but", "if", "are"), or people who might not eat it ("son", "wife").
 */
const REQUEST_WORDS = new Set(
  list(`
  a an and or the this some any of for from in on to with using use up plus also
  i i'd i'll i'm i've we we'd we'll we've me my our us you your let's
  can could would will do have got need want like love make making cook cooking eat serve feed find
  show give suggest recommend help what what's which how please thanks thank hi hey hello cheffy
  something anything idea ideas recipe recipes meal meals dish dishes food
  breakfast brunch lunch dinner supper snack side main course dessert
  tonight today tomorrow now week weeknight weekend night evening monday tuesday wednesday thursday
  friday saturday sunday quick quickly fast easy simple healthy fresh cozy warm nice good great tasty
  delicious favorite favourite new family friendly kid kids guests friends people person
  one two three four five six seven eight nine ten twelve dozen couple half
  minute minutes min mins hour hours hr hrs under within around about serving servings serves
  leftover leftovers fridge freezer pantry frozen canned dried can cans jar bag bunch pack pound pounds
  lb lbs oz cup cups thigh thighs breast breasts wings drumsticks fillet fillets ground minced boneless
  skinless shredded chopped whole
  baked bake roast roasted roasting grilled grill fried sauteed braised pan skillet oven sheet pot
  one-pot instant slow cooker air fryer wok stir fry stew casserole bowl bowls sandwich sandwiches
  taco tacos curry soup salad pie cake`)
);
// "½" and "20-minute" are fine. Anything else, such as "🚫", "=", "w/out" or "-eggs", isn't.
const PLAIN_TEXT =
  /^(?:[\p{L}\p{N}\s.,;:!?'"&%°]|(?<=[\p{L}\p{N}])[-–/](?=\p{N})|(?<=[\p{L}\p{N}])-(?=\p{L}))*$/u;
const NO_AMOUNT = /(?<![\d.,])0(?![\d.,])/;

// Everyday phrases with a "no" in them, or a word that's not on the list. Never a doubt
// about someone, such as "not sure if" or "no idea".
const HARMLESS = new RegExp(
  "\\b(?:(?:not sure|don't know) (?:what|how) to (?:make|cook|do)|not too spicy|don't have much time|" +
    '(?:no more|no longer|less|fewer) than \\d+[- ]?(?:min(?:ute)?s?|hours?|hrs?)|free[- ]range)\\b',
  'giu'
);
/**
 * An allergy, a reaction, a diet, or a "no". Checked as well as the words above, because some
 * of these are made of plain words or could be learned as foods. Wide on purpose:
 * missing a match is fine, and showing an allergen as wanted isn't.
 */
const RULES_OUT = new RegExp(
  [
    // Any "no" that's left. Apostrophes are often missed out.
    "\\b(?:no|not|non|none|never|nothing|neither|nor|without|w/o|cannot|zero)\\b|n't\\b",
    '\\b(?:do|does|did|ca|wo|is|are|should|would|could|have|has)nt\\b|\\bfree\\b',
    // Allergies and reactions, also misspelled.
    'al+[eu]rg|al+ergi|intoleran|sensitiv|c(?:o)?eliac|anaph|epi-?pen|histamine|\\breact',
    '\\b(?:can|could|will|would) (?:\\w+ ){1,3}(?:have|eat|do(?! with))\\b|\\b(?:hives?|rash|rashes|itch\\w*|swell\\w*|swollen|sick|ill|vomit\\w*|nause\\w*|bloat\\w*|cramps?|migraines?|hurts?|hospital|doctor|fodmap|ibs)\\b',
    '\\b(?:trouble|problems?|issues?) with\\b|\\bdisagrees?\\b|\\bupsets?\\b',
    // Asking for something in its place.
    'substitut|replac|alternativ|\\bswap|\\buse for\\b|\\b(?:cook|work|mak)\\w* around\\b|\\b(?:some|any)thing like\\b',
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

/**
 * May this message rule out a food, or say something else about one? True unless it's a plain
 * request. Then no food in the conversation is matched at all.
 */
export function mayRuleOutFood(message: string, extra: ReadonlySet<string> = new Set()): boolean {
  const text = message.replace(/[’‘`´]/g, "'").replace(HARMLESS, ' ');
  if (RULES_OUT.test(text) || !PLAIN_TEXT.test(text) || NO_AMOUNT.test(text)) return true;
  return scan(text, extra).others.some((word) => !REQUEST_WORDS.has(word));
}

/** The foods in a text, and every word that isn't part of one. */
function scan(text: string, extra: ReadonlySet<string>): { foods: NamedFood[]; others: string[] } {
  const written = words(text);
  const keys = written.map(singularizeToken);
  const foods: NamedFood[] = [];
  const others: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    let isPart = false;
    for (let n = Math.min(LONGEST, keys.length - i); n > 0; n--) {
      const key = keys.slice(i, i + n).join(' ');
      const isFood =
        KNOWN.has(key) || (n === 1 && !NOT_FOOD.has(key) && (key in KINDS || extra.has(key)));
      if (!isFood) continue;
      if (!foods.some((f) => f.key === key)) {
        foods.push({ key, label: written.slice(i, i + n).join(' ') });
      }
      i += n - 1;
      isPart = true;
      break;
    }
    if (!isPart) others.push(written[i]);
  }
  return { foods, others };
}

/** The foods a message asks for. None unless it's a plain request. `extra`: from `foodsInRecipes`. */
export const namedFoods = (message: string, extra: ReadonlySet<string> = new Set()): NamedFood[] =>
  mayRuleOutFood(message, extra) ? [] : scan(message, extra).foods;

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
