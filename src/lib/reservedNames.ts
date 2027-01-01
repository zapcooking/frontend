/**
 * Names nobody can claim as <name>@zap.cooking.
 *
 * A member's name is also the first part of their links (zap.cooking/<name>/<post>),
 * so one that matches a page or a file on the site would clash with it. When you add
 * one, `reservedNames.test.ts` fails until its name is here. Pantry checks too, and
 * keeps its own copy: RESERVED_USERNAMES in zapcooking/member-relay, api/reserved-names.ts.
 */

/** Pages, folders and files at the top of the site, in the form a name can take. */
const SITE_NAMES = [
  'about', 'admin', 'api', 'bites', 'bookmarks', 'boost', 'cheffy', 'community', 'cookbook', 'create',
  'debug', 'dev', 'disclosure', 'downloads', 'drafts', 'explore', 'feed', 'fonts', 'fork',
  'founders', 'game', 'grocery', 'groups', 'kitchen', 'list', 'live', 'lnurlpay', 'login',
  'market', 'membership', 'memories', 'mesh', 'messages', 'models', 'notifications', 'nourish',
  'onboarding', 'pack', 'packs', 'pantry', 'polls', 'pow', 'premium', 'privacy', 'reads',
  'recent', 'recipe', 'recipes', 'search', 'settings', 'souschef', 'sponsors', 'support', 'tag',
  'tags', 'terms', 'themes', 'user', 'wallet', 'watch', 'with', 'zappy'
];

/** Names that look official, or that other services expect to find. */
const OFFICIAL_NAMES = [
  'abuse', 'administrator', 'bot', 'contact', 'cooking', 'email', 'ftp', 'help', 'info',
  'localhost', 'mail', 'mod', 'moderator', 'noreply', 'official', 'postmaster', 'root',
  'security', 'staff', 'system', 'team', 'webmaster', 'www', 'zap', 'zapcooking'
];

const RESERVED = new Set([...SITE_NAMES, ...OFFICIAL_NAMES]);

export function isReservedName(name: string): boolean {
  return RESERVED.has(name.trim().toLowerCase());
}
