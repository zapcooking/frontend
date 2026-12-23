import { parseCoordinate } from './coordinate';

// General-purpose content relays (recipes, notes, packs, engagement).
// Profile/relay-list-only relays like purplepag.es live in DEFAULT_OUTBOX_RELAY_URLS
// so kind:1 / kind:30023 queries aren't wasted on relays that reject content kinds.
export const standardRelays = [
  'wss://nos.lol',
  'wss://relay.nostr.net',
  'wss://relay.primal.net',
  'wss://nostr.wine'
];

export type recipeTag =
  | string
  | {
      title: string;
      visableTitle?: string;
      emoji?: string;
    };

export type recipeTagSimple = {
  title: string;
  emoji?: string;
};

// Default profile image URL
export const DEFAULT_PROFILE_IMAGE = 'https://zap.cooking/default-pfp.jpg';

// NIP-89 Client identification
export const CLIENT_TAG_IDENTIFIER = 'Zap Cooking';
export const CLIENT_DISPLAY_NAME = 'Zap Cooking';

// Recipe tag prefixes
// New recipes use 'zapcooking', old recipes use 'nostrcooking' for backward compatibility
export const RECIPE_TAG_PREFIX_NEW = 'zapcooking';
export const RECIPE_TAG_PREFIX_LEGACY = 'nostrcooking';
export const RECIPE_TAGS = [RECIPE_TAG_PREFIX_NEW, RECIPE_TAG_PREFIX_LEGACY]; // For filtering (supports both)

/**
 * Is this event a recipe? A kind-30023 long-form event carrying one of
 * RECIPE_TAGS as a `t` tag (matched case-insensitively). Other kind-30023
 * events are articles. Kind 35000 (the dropped premium-recipe test) is not
 * a recipe here.
 */
export function isTaggedRecipe(event: { kind?: number; tags?: unknown }): boolean {
  if (event.kind !== 30023 || !Array.isArray(event.tags)) return false;
  return event.tags.some(
    (t) =>
      Array.isArray(t) &&
      t[0] === 't' &&
      typeof t[1] === 'string' &&
      RECIPE_TAGS.includes(t[1].toLowerCase())
  );
}

/**
 * Dev / e2e test recipes that should never surface anywhere on the site.
 * Coordinates are NIP-01 addressable keys `kind:pubkey:d-tag` (not event ids),
 * so later replaceable revisions stay hidden too.
 *
 * These entries are artifacts of a process failure that has now happened
 * twice: live-write test gates (first an Android build, then the iOS 2.3
 * live-publish gate) published test recipes to production relays and then
 * discarded the ephemeral signing keys before cleaning up, making NIP-09
 * deletion impossible. If you are here to add another coordinate, stop and
 * fix the test instead — live-publish tests must publish, verify, and
 * DELETE with the same key before discarding it. This list is damage
 * control, not the normal fix.
 *
 * This list is duplicated across three codebases with no shared package.
 * Any change here must be mirrored in:
 *   Android: app/src/main/kotlin/cooking/zap/app/nostr/HiddenRecipes.kt
 *   iOS:     HiddenRecipes.swift
 * Drift means a recipe hidden on one client stays visible on another.
 *
 * Source naddrs (19): zc-pr11 / pr10 / pr11-ghost / pr10-zero-parse* / e2e-*.
 */
export const HIDDEN_RECIPE_COORDINATES: ReadonlySet<string> = new Set([
  '30023:8b739c62ed2a9b76c2836a18a6bc9a480b6f8d902b8f702083dfae20bf6b15b9:zc-pr11-test-bravo',
  '30023:8b739c62ed2a9b76c2836a18a6bc9a480b6f8d902b8f702083dfae20bf6b15b9:zc-pr11-test-alpha',
  '30023:8b739c62ed2a9b76c2836a18a6bc9a480b6f8d902b8f702083dfae20bf6b15b9:pr10-pancakes',
  '30023:a22a71c97b536902adb2b15f3e56014d2a2a2adc0c2d99f3996081455cc4ea92:pr11-ghost-recipe',
  '30023:a22a71c97b536902adb2b15f3e56014d2a2a2adc0c2d99f3996081455cc4ea92:pr10-zero-parse2',
  '30023:a22a71c97b536902adb2b15f3e56014d2a2a2adc0c2d99f3996081455cc4ea92:pr10-zero-parse',
  '30023:772e4f7ffd63a09748eb231e40e4dbd772fe997b8748c194f6204cfd8e4c933f:e2e-salad',
  '30023:772e4f7ffd63a09748eb231e40e4dbd772fe997b8748c194f6204cfd8e4c933f:e2e-toast',
  '30023:772e4f7ffd63a09748eb231e40e4dbd772fe997b8748c194f6204cfd8e4c933f:e2e-curry',
  '30023:783f7c04246e161314bd33853b20aecd3b027e3ef9c9783ec3d973365a2f269c:e2e-salad',
  '30023:bcaa6d25a3cac844c4631e082f62917fb6c8e3b80a3a05c87a65444310f04921:e2e-salad',
  '30023:434b9310a45d05d97c1d45354fb4a9857bf181db3194e107402c6cb002164c9a:e2e-salad',
  '30023:434b9310a45d05d97c1d45354fb4a9857bf181db3194e107402c6cb002164c9a:e2e-curry',
  '30023:f74290982a8cce6b8f869f3c33f5f9844bcbaf9ad22909904aae6f04efce69f4:e2e-curry',
  '30023:5a866ed1f65d68aec7c1879f810eff389ec15bfccf685b303df040d072f50864:e2e-curry',
  '30023:f62cdccd2c958cdd9726351cbc0e804ab9e32c47f6c62d649b0aaa23f9651f0d:e2e-salad',
  '30023:f62cdccd2c958cdd9726351cbc0e804ab9e32c47f6c62d649b0aaa23f9651f0d:e2e-curry',
  '30023:dd7e9c53ae4509aba878370c7285395e5d61b98e8eabdb33afa4deb6b6f68c13:e2e-salad',
  '30023:dd7e9c53ae4509aba878370c7285395e5d61b98e8eabdb33afa4deb6b6f68c13:e2e-curry'
]);

/**
 * d-tag prefixes that mark junk test recipes regardless of pubkey. The iOS
 * 2.3 live-publish gate spread nine recipes across eight ephemeral pubkeys,
 * so an exact-coordinate (or pubkey) list would grow with every future gate
 * run; the shared d-tag prefix is the stable identifier. Mirror changes in
 * the Android/iOS files listed above.
 */
export const HIDDEN_RECIPE_DTAG_PREFIXES = ['ios-2.3-live-publish-'] as const;

/** True when a recipe coordinate is on the permanent site-wide hide list. */
export function isHiddenRecipeCoordinate(
  kind: number | undefined | null,
  pubkey: string | undefined | null,
  dTag: string | undefined | null
): boolean {
  if (kind == null || !pubkey || !dTag) return false;
  if (HIDDEN_RECIPE_COORDINATES.has(`${kind}:${pubkey}:${dTag}`)) return true;
  // Prefix matching is recipe-only so a non-recipe addressable event (e.g. a
  // kind-30001 cookbook list) with a colliding d-tag is never swallowed.
  if (kind !== 30023 && kind !== GATED_RECIPE_KIND) return false;
  return HIDDEN_RECIPE_DTAG_PREFIXES.some((prefix) => dTag.startsWith(prefix));
}

/** True when a nostr event (NDKEvent-shaped) is on the site-wide hide list. */
export function isHiddenRecipeEvent(event: {
  kind?: number | null;
  pubkey?: string;
  tags?: readonly (readonly string[])[];
}): boolean {
  const dTag = event.tags?.find((t) => t[0] === 'd')?.[1];
  return isHiddenRecipeCoordinate(event.kind, event.pubkey, dTag);
}

/** True when an addressable coordinate string (`kind:pubkey:d-tag`) is hidden. */
export function isHiddenRecipeATag(aTag: string | undefined | null): boolean {
  if (!aTag) return false;
  const c = parseCoordinate(aTag);
  return !!c && isHiddenRecipeCoordinate(c.kind, c.pubkey, c.identifier);
}

// Kind used by the retired NIP-108 "premium recipes" experiment (addressable,
// 30000-39999 range). The paywall and its endpoints are gone, but kind-35000
// recipes still exist on relays, so routing, feeds, OG and scheduling keep
// treating them as recipes and rendering whatever content the event carries.
export const GATED_RECIPE_KIND = 35000;

export const recipeTags: recipeTagSimple[] = [
  { title: 'Alcohol', emoji: '🍸' },
  { title: 'Nuts', emoji: '🥜' },
  { title: 'American', emoji: '🇺🇸' },
  { title: 'Apple', emoji: '🍎' },
  { title: 'Argentinian', emoji: '🇦🇷' },
  { title: 'Asian', emoji: '🥢' },
  { title: 'Australian', emoji: '🇦🇺' },
  { title: 'Austrian', emoji: '🇦🇹' },
  { title: 'Bacon', emoji: '🥓' },
  { title: 'Baked', emoji: '⏲️' },
  { title: 'Beans', emoji: '🧆' },
  { title: 'Beef', emoji: '🐄' },
  { title: 'Belgian', emoji: '🇧🇪' },
  { title: 'Blended', emoji: '🥤' },
  { title: 'Brazilian', emoji: '🇧🇷' },
  { title: 'Bread', emoji: '🍞' },
  { title: 'Breakfast', emoji: '🍳' },
  { title: 'Broccoli' },
  { title: 'Cabbage' },
  { title: 'Cajun' },
  { title: 'Cake', emoji: '🍰' },
  { title: 'Caribbean', emoji: '🏝️' },
  { title: 'Cheese', emoji: '🧀' },
  { title: 'Chicken', emoji: '🍗' },
  { title: 'Chinese', emoji: '🥡' },
  { title: 'Chocolate', emoji: '🍫' },
  { title: 'Christmas', emoji: '🎄' },
  { title: 'Cocktail', emoji: '🍹' },
  { title: 'Coconut', emoji: '🥥' },
  { title: 'Cookies', emoji: '🍪' },
  { title: 'Coffee', emoji: '☕' },
  { title: 'Corn', emoji: '🌽' },
  { title: 'Cream', emoji: '🥛' },
  { title: 'Curry', emoji: '🍛' },
  { title: 'Danish' },
  { title: 'Dessert', emoji: '🧁' },
  { title: 'Dominican', emoji: '🇩🇴' },
  { title: 'Dressing' },
  { title: 'Drinks', emoji: '🥤' },
  { title: 'Duck', emoji: '🦆' },
  { title: 'Dumpling', emoji: '🥟' },
  { title: 'Dutch', emoji: '🇳🇱' },
  { title: 'Easter', emoji: '🐰' },
  { title: 'Easy', emoji: '😌' },
  { title: 'Eggs', emoji: '🥚' },
  { title: 'English', emoji: '🏴' },
  { title: 'Ethiopian', emoji: '🇪🇹' },
  { title: 'Feta', emoji: '🧀' },
  { title: 'Filipino', emoji: '🇵🇭' },
  { title: 'Fish', emoji: '🐟' },
  { title: 'French', emoji: '🇫🇷' },
  { title: 'Frozen', emoji: '🥶' },
  { title: 'Fruit', emoji: '🍇' },
  { title: 'Fry', emoji: '🍟' },
  { title: 'Galician' },
  { title: 'Garlic', emoji: '🧄' },
  { title: 'German', emoji: '🇩🇪' },
  { title: 'Greek', emoji: '🇬🇷' },
  { title: 'Ham', emoji: '🍖' },
  { title: 'Hungarian', emoji: '🇭🇺' },
  { title: 'Indian', emoji: '🇮🇳' },
  { title: 'Irish', emoji: '☘️' },
  { title: 'Israeli', emoji: '🇮🇱' },
  { title: 'Italian', emoji: '🇮🇹' },
  { title: 'Jamaican', emoji: '🇯🇲' },
  { title: 'Jam' },
  { title: 'Japanese', emoji: '🇯🇵' },
  { title: 'Korean', emoji: '🇰🇷' },
  { title: 'Keto', emoji: '🥓' },
  { title: 'Lamb', emoji: '🐑' },
  { title: 'Lebanese', emoji: '🇱🇧' },
  { title: 'Lemons', emoji: '🍋' },
  { title: 'Lentil' },
  { title: 'Liquor', emoji: '🥃' },
  { title: 'Liver', emoji: '🍖' },
  { title: 'Lunch', emoji: '🥪' },
  { title: 'Meat', emoji: '🥩' },
  { title: 'Mediterranean', emoji: '🏖️' },
  { title: 'Mexican', emoji: '🇲🇽' },
  { title: 'Middle-Eastern', emoji: '🧆' },
  { title: 'Milk', emoji: '🥛' },
  { title: 'Moroccan', emoji: '🇲🇦' },
  { title: 'Mushrooms', emoji: '🍄' },
  { title: 'Mutton', emoji: '🐑' },
  { title: 'Nigerian', emoji: '🇳🇬' },
  { title: 'Noodles', emoji: '🍜' },
  { title: 'Oven', emoji: '🔥' },
  { title: 'Palestinian' },
  { title: 'Pancake', emoji: '🥞' },
  { title: 'Pasta', emoji: '🍝' },
  { title: 'Pastry', emoji: '🥐' },
  { title: 'Pate' },
  { title: 'Peppers', emoji: '🌶️' },
  { title: 'Persian', emoji: '🇮🇷' },
  { title: 'Peruvian', emoji: '🇵🇪' },
  { title: 'Pie', emoji: '🥧' },
  { title: 'Pizza', emoji: '🍕' },
  { title: 'Polish', emoji: '🇵🇱' },
  { title: 'Pork', emoji: '🐖' },
  { title: 'Portuguese', emoji: '🇵🇹' },
  { title: 'Potato', emoji: '🥔' },
  { title: 'Pub' },
  { title: 'Quebec', emoji: '🍁' },
  { title: 'Quick', emoji: '🌭' },
  { title: 'Raw' },
  { title: 'Rice', emoji: '🍚' },
  { title: 'Roast', emoji: '🍖' },
  { title: 'Romanian', emoji: '🇷🇴' },
  { title: 'Russian', emoji: '🇷🇺' },
  { title: 'Salad', emoji: '🥗' },
  { title: 'Sandwich', emoji: '🥪' },
  { title: 'Sauce', emoji: '🍲' },
  { title: 'Sausage', emoji: '🌭' },
  { title: 'Seafood', emoji: '🦐' },
  { title: 'Shaken', emoji: '🫨' },
  { title: 'Shrimp', emoji: '🦐' },
  { title: 'Side' },
  { title: 'Slowcooked', emoji: '⏳' },
  { title: 'Smoothie', emoji: '🥤' },
  { title: 'Snack', emoji: '🍿' },
  { title: 'Somali', emoji: '🇸🇴' },
  { title: 'Soup', emoji: '🍲' },
  { title: 'Sourdough', emoji: '🍞' },
  { title: 'Southern' },
  { title: 'Southwest' },
  { title: 'Spanish', emoji: '🇪🇸' },
  { title: 'Spice', emoji: '🌶️' },
  { title: 'Spicy', emoji: '🌶️' },
  { title: 'Spinach', emoji: '🍃' },
  { title: 'Spread' },
  { title: 'Squash' },
  { title: 'Steak', emoji: '🥩' },
  { title: 'Stew', emoji: '🍲' },
  { title: 'Stirred', emoji: '🥄' },
  { title: 'Stock', emoji: '🍲' },
  { title: 'Supper', emoji: '🍽️' },
  { title: 'Swedish', emoji: '🇸🇪' },
  { title: 'Sweet', emoji: '🍬' },
  { title: 'Swiss', emoji: '🇨🇭' },
  { title: 'Syrup', emoji: '🍯' },
  { title: 'Thai', emoji: '🇹🇭' },
  { title: 'Tofu', emoji: '🥢' },
  { title: 'Tomato', emoji: '🍅' },
  { title: 'Tortilla', emoji: '🌮' },
  { title: 'Traditional' },
  { title: 'Traybake' },
  { title: 'Tuna', emoji: '🐟' },
  { title: 'Tunisian', emoji: '🇹🇳' },
  { title: 'Turkey', emoji: '🦃' },
  { title: 'Turkish', emoji: '🇹🇷' },
  { title: 'Ukrainian', emoji: '🇺🇦' },
  { title: 'Uzbek', emoji: '🇺🇿' },
  { title: 'Veal', emoji: '🐄' },
  { title: 'Vegetables', emoji: '🥦' },
  { title: 'Vegan', emoji: '🌱' },
  { title: 'Raw Vegan' },
  { title: 'Vietnamese', emoji: '🇻🇳' },
  { title: 'Wholemeal' },
  { title: 'Wine', emoji: '🍷' },
  { title: 'Yucatecan', emoji: '🇲🇽' },
  { title: 'Healthy', emoji: '🍏' },
  { title: 'Gluten Free', emoji: '🥗' }
];

// Curated tags for the discovery page (60 tags)
export const CURATED_TAGS: string[] = [
  // Intent
  'Easy',
  'Quick',
  'Breakfast',
  'Lunch',
  'Supper',
  'Dessert',
  'Snack',
  'Drinks',
  'Smoothie',
  // Cuisines
  'American',
  'Asian',
  'Chinese',
  'French',
  'German',
  'Greek',
  'Indian',
  'Italian',
  'Japanese',
  'Mexican',
  'Spanish',
  'Thai',
  'Turkish',
  'Vietnamese',
  'Mediterranean',
  'Middle-Eastern',
  'Brazilian',
  'Filipino',
  'Lebanese',
  // Proteins
  'Beef',
  'Chicken',
  'Fish',
  'Lamb',
  'Pork',
  'Seafood',
  'Steak',
  'Turkey',
  'Duck',
  'Eggs',
  'Tofu',
  // Ingredients
  'Apple',
  'Beans',
  'Bread',
  'Cheese',
  'Chocolate',
  'Coconut',
  'Corn',
  'Cream',
  'Fruit',
  'Garlic',
  'Mushrooms',
  'Noodles',
  'Pasta',
  'Peppers',
  'Potato',
  'Rice',
  'Spinach',
  'Tomato',
  'Vegetables',
  // Meals
  'Pizza',
  'Pasta',
  'Soup',
  'Salad',
  'Sandwich',
  // Methods
  'Baked',
  'Fry',
  'Oven',
  'Roast',
  'Slowcooked',
  // Lifestyle
  'Vegan',
  'Keto',
  'Healthy',
  'Gluten Free',
  // Flavor
  'Spicy',
  'Sweet',
  'Curry'
];

// Tag sections for the discovery page
export type TagSection = {
  emoji: string;
  title: string;
  tags: string[];
};

export const CURATED_TAG_SECTIONS: TagSection[] = [
  {
    emoji: '🍽️',
    title: 'Why are you cooking?',
    tags: ['Easy', 'Quick', 'Breakfast', 'Lunch', 'Supper', 'Dessert', 'Snack', 'Drinks']
  },
  {
    emoji: '🌍',
    title: 'Explore by culture',
    tags: [
      'American',
      'Asian',
      'Chinese',
      'French',
      'German',
      'Greek',
      'Indian',
      'Italian',
      'Japanese',
      'Mexican',
      'Spanish',
      'Thai',
      'Turkish',
      'Vietnamese',
      'Mediterranean',
      'Middle-Eastern',
      'Brazilian',
      'Filipino',
      'Lebanese'
    ]
  },
  {
    emoji: '🥩',
    title: 'Proteins',
    tags: [
      'Beef',
      'Chicken',
      'Fish',
      'Lamb',
      'Pork',
      'Seafood',
      'Steak',
      'Turkey',
      'Duck',
      'Eggs',
      'Tofu'
    ]
  },
  {
    emoji: '🥕',
    title: 'Ingredients',
    tags: [
      'Apple',
      'Beans',
      'Bread',
      'Cheese',
      'Chocolate',
      'Coconut',
      'Corn',
      'Cream',
      'Fruit',
      'Garlic',
      'Mushrooms',
      'Noodles',
      'Pasta',
      'Peppers',
      'Potato',
      'Rice',
      'Spinach',
      'Tomato',
      'Vegetables'
    ]
  },
  {
    emoji: '🍳',
    title: 'Meals',
    tags: ['Pizza', 'Pasta', 'Soup', 'Salad', 'Sandwich', 'Smoothie', 'Breakfast', 'Lunch', 'Supper']
  },
  {
    emoji: '🔥',
    title: 'Methods',
    tags: ['Baked', 'Fry', 'Oven', 'Roast', 'Slowcooked']
  },
  {
    emoji: '🥗',
    title: 'Lifestyle',
    tags: ['Vegan', 'Keto', 'Healthy', 'Gluten Free']
  },
  {
    emoji: '🌶️',
    title: 'Flavor',
    tags: ['Spicy', 'Sweet', 'Curry']
  }
];

// Tag aliases for normalization (maps variations to canonical tag names)
export const TAG_ALIASES: Record<string, string> = {
  Spice: 'Spicy',
  Spices: 'Spicy',
  Hot: 'Spicy',
  Vegetarian: 'Vegan', // Note: This is a simplification, but helps with normalization
  'Gluten-Free': 'Gluten Free',
  GlutenFree: 'Gluten Free',
  'Middle Eastern': 'Middle-Eastern',
  MiddleEastern: 'Middle-Eastern'
};
