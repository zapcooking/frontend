/**
 * /pow ("Proof of Work") configuration.
 *
 * PUBLIC_REPOS and COUNT_ONLY_REPOS together form the ONLY allowlist
 * (REPOS). Nothing in the pow pipeline reads the org as a whole: the sync
 * walks these repos by name, rollup() drops any record from elsewhere, and
 * the org webhook filters against this same allowlist.
 *
 * - PUBLIC_REPOS carry full PR metadata (title, URL, number, labels) and
 *   populate "Recently shipped".
 * - COUNT_ONLY_REPOS are private repos counted for aggregate stats only
 *   (totals, daily map, monthly counts, streak, contributors). Title, URL,
 *   PR number, labels, branch, and file names are never queried (where
 *   avoidable), never stored in KV, never logged, and never returned by
 *   /api/pow or /pow. Webhook edited/labeled events for them are ignored.
 *
 * The fine-grained GitHub token is scoped to these five repos with
 * read-only Pull requests permission (plus automatic Metadata) — that's
 * the second wall.
 */

export const POW_ORG = 'zapcooking';

/** Lightning address behind the /pow page's "zap the team" button. */
export const TEAM_LIGHTNING_ADDRESS = 'zapcooking@sats.zap.cooking';

/** Public repos shown with full metadata, including "Recently shipped". `mobile` is dormant in 2026 and left out. */
export const PUBLIC_REPOS = ['frontend', 'zap_cooking_android', 'zapcooking_ios'] as const;
export type PublicPowRepo = (typeof PUBLIC_REPOS)[number];

/** Private repos counted for aggregate totals/activity only — never "Recently shipped", no titles/links/numbers/labels. */
export const COUNT_ONLY_REPOS = ['member-relay', 'feed-relay'] as const;
export type CountOnlyPowRepo = (typeof COUNT_ONLY_REPOS)[number];

export const REPOS = [...PUBLIC_REPOS, ...COUNT_ONLY_REPOS] as const;
export type PowRepo = (typeof REPOS)[number];

export function isPowRepo(repo: string): repo is PowRepo {
  return (REPOS as readonly string[]).includes(repo);
}

export function isPublicPowRepo(repo: string): repo is PublicPowRepo {
  return (PUBLIC_REPOS as readonly string[]).includes(repo);
}

export function isCountOnlyRepo(repo: string): repo is CountOnlyPowRepo {
  return (COUNT_ONLY_REPOS as readonly string[]).includes(repo);
}

/**
 * Inclusive lower bound on mergedAt: midnight in TIME_ZONE, so the year
 * boundary uses the same zone as every other bucket. The live count gate
 * searches `merged:>=2026-01-01T00:00:00-05:00` to match.
 *
 * It carries an offset, so never compare it to GitHub's `…Z` timestamps
 * as strings — use START_MS.
 */
export const START = '2026-01-01T00:00:00-05:00';
export const START_MS = Date.parse(START);

/**
 * Days, months and streaks are bucketed in this zone: the team merges in
 * the Eastern evening, and UTC would push those onto the next day.
 */
export const TIME_ZONE = 'America/New_York';

/**
 * GraphQL `author.login` values for bots (the REST/CLI form is `app/<login>`).
 * Their PRs count in totals but are credited to one Automation bucket.
 */
export const BOT_AUTHORS: readonly string[] = ['copilot-swe-agent', 'dependabot'];

/**
 * Files whose line counts are noise (lockfiles, images, the spam model,
 * BIP-39 wordlists, Xcode project files). Subtracted into counted*; the
 * raw additions/deletions are kept alongside.
 */
export const EXCLUDE: readonly string[] = [
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/Package.resolved',
  '**/Podfile.lock',
  '**/gradle.lockfile',
  '**/*.png',
  '**/*.svg',
  '**/*.jpg',
  '**/model.txt',
  '**/bip39-*.txt',
  '**/*.pbxproj',
  // A 135,837-line plan doc committed by accident. Exact path, so its
  // addition and any later deletion both drop out.
  'docs/plans/stable-balance-zaps.md'
];

/**
 * Bump whenever EXCLUDE changes. Counted totals are computed at fetch time
 * and stored (per-file lists are not), so a new list only takes effect
 * through a re-fetch: a stored summary with a different version triggers
 * a full, chunked resync. Summaries written before this existed are v1.
 */
export const EXCLUDE_VERSION = 2;

/** Minimal glob → RegExp: `**\/` = any directory prefix (incl. none), `*` = within one segment. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

const EXCLUDE_RES = EXCLUDE.map(globToRegExp);

export function isExcludedPath(path: string): boolean {
  return EXCLUDE_RES.some((re) => re.test(path));
}

export function isBotAuthor(login: string | null): boolean {
  return login !== null && BOT_AUTHORS.includes(login);
}
