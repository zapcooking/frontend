/**
 * Discovery settings for the web app: how much room one author may take at
 * the top of the default recipe feed, and which accounts are held out of
 * discovery. Change them here; nothing else hardcodes either.
 *
 * Dependency-free on purpose (server loaders, client pages and vitest all
 * import it).
 */

/**
 * At most this many recipes per author (Nostr pubkey) in each block of
 * RECIPE_FEED_CAP_WINDOW cards in the default recipe feed (/recipes), from
 * the top down. Over-cap recipes move to the next block; nothing is dropped.
 * Set it to 3 to tighten the cap.
 */
export const RECIPE_FEED_AUTHOR_CAP = 4;

/** The block size the cap applies to (every block, not just the first). */
export const RECIPE_FEED_CAP_WINDOW = 20;

export interface DiscoveryExclusion {
  /** Canonical Nostr pubkey: 64 lower-case hex characters. Never a name. */
  pubkey: string;
  /** Why the account is held out, for whoever reads this next. */
  reason: string;
  /** ISO date the entry was added. */
  since: string;
}

/**
 * Accounts held out of web discovery: the /explore homepage (featured slots,
 * every author-attributed card), the /recipes feed, recipe tag pages, the
 * recipe mesh, Nourish's ranked recipes, recipe posts in the Fresh feed, and
 * recipe recommendations (the Fresh feed's recipe-box cards, Cheffy's
 * meal-plan catalog, Keepers suggestions, the "More from this chef" rail).
 * They aren't suggested as a cook to follow at sign-up either.
 *
 * Paid boosts are exempt: a paid placement keeps showing in its disclosed
 * section on /explore.
 *
 * Not a takedown. Direct recipe URLs, search, the author's profile, recipes
 * people saved or planned, relay storage and the native apps are untouched;
 * for those, the Reads blocklist (`$lib/reads/moderationConfig`,
 * /admin/reads-moderation) is the tool.
 *
 * Reversible: delete the entry and deploy. Nothing is stored anywhere else,
 * and cached homepage data is re-checked against this list on every read
 * (`moderateLandingData`), so both adding and removing take effect with the
 * deploy.
 *
 * Entries are matched by pubkey only. An entry that is not 64 hex characters
 * is ignored (and fails `exclusion.test.ts`).
 */
// A prolific author is normally spread through the feed by
// RECIPE_FEED_AUTHOR_CAP. Add an entry only to remove an account from
// discovery entirely.
export const DISCOVERY_EXCLUSIONS: readonly DiscoveryExclusion[] = [
  {
    // NYT Cooking Archiver
    pubkey: 'e27610e47414e81cdfc112e19eadb4e6304fc0cb0dfb6b4bee0061ced16969f5',
    reason: 'Held out of recipe discovery: most of the newest recipes were from this one account.',
    since: '2026-12-28'
  }
];
