/**
 * What membership includes, and the Cook+ pitch: one place for the words, shared
 * by the membership page, the pages after payment and the discovery modal.
 *
 * Outcome first, mechanism second: each tool is described by what the cook
 * gets, not by what the software does. Icons are mapped in the components
 * (they are Svelte components and cannot live in a plain module).
 */

import { CHEFFY_MONTHLY_MESSAGES } from '$lib/cookPlusPricing';
import { freshViewHref } from '$lib/freshFeed/topicRoute';

export const COOK_PLUS_HEADLINE = 'Your kitchen, supercharged.';

export type MemberPerkKey =
  | 'souschef'
  | 'cheffy'
  | 'planner'
  | 'nourish'
  | 'fresh'
  | 'themes'
  | 'groups'
  | 'photos'
  | 'pantry'
  | 'badge';

export interface PerkLink {
  text: string;
  href: string;
}

export interface MemberPerk {
  key: MemberPerkKey;
  name: string;
  /** One line, true for every plan. */
  line: string;
  emoji: string;
  /** Where the perk opens, main one first. */
  links: readonly [PerkLink, ...PerkLink[]];
}

/** Stands for the member's own profile; `perkHref` fills it in. */
export const OWN_PROFILE = '/user';

/**
 * Everything a membership includes. This is the one list: the sales page, the
 * members' page and the pages after payment all read it. A page may show
 * fewer perks, never one that isn't here.
 */
export const MEMBER_PERKS: readonly MemberPerk[] = [
  {
    key: 'souschef',
    name: 'Sous Chef',
    line: 'Turn a cookbook photo or pasted text into a recipe you can keep. Links work too.',
    emoji: '🪄',
    links: [{ text: 'Save a recipe', href: '/souschef' }]
  },
  {
    key: 'cheffy',
    name: 'Cheffy',
    line: `Ask what to make, or get help while you cook. ${CHEFFY_MONTHLY_MESSAGES} messages a month.`,
    emoji: '🧑‍🍳',
    links: [{ text: 'Ask Cheffy', href: '/cheffy' }]
  },
  {
    key: 'planner',
    name: 'Plan with Cheffy',
    line: 'Fill your week with real recipes from Zap Cooking.',
    emoji: '🗓️',
    links: [{ text: 'Plan my week', href: '/my-kitchen/planner' }]
  },
  {
    key: 'nourish',
    name: 'Nourish',
    line: 'See what a recipe does for your body.',
    emoji: '🌿',
    links: [{ text: 'Check a recipe', href: '/nourish' }]
  },
  {
    key: 'fresh',
    name: 'Fresh, all the way back',
    line: 'Food posts back to 2023, not just the last 14 days.',
    emoji: '🍅',
    links: [
      { text: 'Open Fresh', href: '/feed?tab=fresh' },
      { text: 'Browse topics', href: freshViewHref('topics') },
      { text: 'On this day', href: freshViewHref('onthisday') },
      { text: 'Time machine', href: freshViewHref('timemachine') }
    ]
  },
  {
    key: 'themes',
    name: 'Every theme',
    line: 'Every paid theme is unlocked.',
    emoji: '🎨',
    links: [{ text: 'Pick a theme', href: '/themes' }]
  },
  {
    key: 'groups',
    name: 'Your own group chats',
    line: 'Start one and invite anyone.',
    emoji: '💬',
    links: [{ text: 'Start a group', href: '/groups' }]
  },
  {
    key: 'photos',
    name: 'Cheffy on food photos',
    line: 'Tap Cheffy on a photo in the feed to draft a reply or recipe.',
    emoji: '📷',
    links: [{ text: 'Open the feed', href: '/feed' }]
  },
  {
    key: 'pantry',
    name: 'The Pantry',
    line: 'Our members-only relay, for use in other Nostr apps.',
    emoji: '🧺',
    links: [{ text: 'Open the Pantry', href: '/pantry' }]
  },
  {
    key: 'badge',
    name: 'Member badge',
    line: 'Shows on your profile.',
    emoji: '⭐',
    links: [{ text: 'See my profile', href: OWN_PROFILE }]
  }
];

/**
 * The zap.cooking name. Part of every membership, but kept apart from the
 * list above because it is chosen in its own step, not opened from a link.
 */
export const NAME_PERK = {
  key: 'name',
  name: 'Your own zap.cooking name',
  line: 'People will see it on your profile, here and in other Nostr apps.'
} as const;

/** The members' page puts these first, as large cards. */
export const COOK_PERK_KEYS: readonly MemberPerkKey[] = [
  'souschef',
  'cheffy',
  'planner',
  'nourish'
];

export function memberPerk(key: MemberPerkKey): MemberPerk {
  const perk = MEMBER_PERKS.find((candidate) => candidate.key === key);
  if (!perk) throw new Error(`Unknown perk: ${key}`);
  return perk;
}

/** A perk link's address, with the member's own profile (npub) filled in. */
export function perkHref(link: PerkLink, npub: string): string {
  return link.href === OWN_PROFILE ? `${OWN_PROFILE}/${npub}` : link.href;
}

export type CookPlusToolKey = 'souschef' | 'nourish' | 'cheffy';

export interface CookPlusTool {
  key: CookPlusToolKey;
  name: string;
  /** The result, as a short headline. */
  outcome: string;
  /** How it happens, one or two sentences. */
  body: string;
  /** One line for compact surfaces (the modal). */
  short: string;
  href: string;
}

export const COOK_PLUS_TOOLS: readonly CookPlusTool[] = [
  {
    key: 'souschef',
    name: memberPerk('souschef').name,
    outcome: 'Any recipe, in your kitchen in seconds.',
    body: 'Paste a link, snap a photo of a cookbook page, or drop in text. Sous Chef turns it into a clean recipe you can cook, scale, and keep.',
    short: 'Save any recipe from a link, photo, or text.',
    href: memberPerk('souschef').links[0].href
  },
  {
    key: 'nourish',
    name: memberPerk('nourish').name,
    outcome: 'Understand more than the macros.',
    body: 'See how a recipe scores across real food, gut health, protein, inflammation, blood sugar, brain health, and more. Not a grade. Just guidance.',
    short: memberPerk('nourish').line,
    href: memberPerk('nourish').links[0].href
  },
  {
    key: 'cheffy',
    name: memberPerk('cheffy').name,
    outcome: 'Help when you actually need it.',
    body: `Ask what to make, use what's already in your kitchen, or get help while you're cooking. ${CHEFFY_MONTHLY_MESSAGES} messages a month.`,
    short: `Get answers mid-cook, ${CHEFFY_MONTHLY_MESSAGES} messages a month.`,
    href: memberPerk('cheffy').links[0].href
  }
];

export interface CookPlusPerk {
  key: string;
  label: string;
  detail: string;
}

/** The sales page's "Also included": what its tool and Fresh sections don't cover. */
export const COOK_PLUS_PERKS: readonly CookPlusPerk[] = [
  { key: NAME_PERK.key, label: NAME_PERK.name, detail: NAME_PERK.line },
  ...(['planner', 'photos', 'groups', 'themes', 'pantry', 'badge'] as const).map((key) => {
    const { name, line } = memberPerk(key);
    return { key, label: name, detail: line };
  })
];

/** The Fresh feed relay members can add to other Nostr apps. */
export const FRESH_FEED_RELAY = 'wss://feed.zap.cooking';

/** What membership adds to the Fresh feed (and the feed relay). */
export const FRESH_FEED_PERKS: readonly CookPlusPerk[] = [
  {
    key: 'history',
    label: 'Full history',
    detail:
      'The curated food & drink archive back to 2023 — nearly 37,000 posts, not just the last 14 days.'
  },
  {
    key: 'topics',
    label: 'Topic feeds',
    detail: '44 topics, including Meat, Soups, Japanese, Garden, Cakes, Cheese and Homestead.'
  },
  {
    key: 'onthisday',
    label: 'On this day',
    detail: 'What the community cooked 1–2 years ago today.'
  },
  {
    key: 'timemachine',
    label: 'Time machine',
    detail: 'Browse the archive month by month.'
  },
  {
    key: 'apps',
    label: 'Use it in other Nostr apps',
    detail: `Add ${FRESH_FEED_RELAY} and log in. Works in apps that support relay login (Amethyst, Coracle, Damus, noStrudel, Nostur); not Primal.`
  }
];

export const FRESH_FEED_FREE =
  'Free for everyone: Fresh with the last 14 days, and every recipe at any age.';

export const FRESH_FEED_PRIVACY =
  'No tracking — no view counts or reading history. Logging in to the feed only checks membership.';
