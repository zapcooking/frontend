/**
 * Author spread in the default recipe feed: no author takes more than `cap`
 * of any block of `window` results, from the top of the feed down.
 *
 * Pure, and a function of the whole ranked list loaded so far, so the result
 * is the same however the list arrived (one page or several load-more
 * calls). It only reorders: every input item is in `opening` or `rest`,
 * exactly once.
 */

import { RECIPE_FEED_AUTHOR_CAP, RECIPE_FEED_CAP_WINDOW } from './config';

export interface OpeningOptions {
  cap?: number;
  window?: number;
}

export interface Opening<T> {
  /** The first results, in ranking order, at most `cap` per author and `window` long. */
  opening: T[];
  /** Everything else, in ranking order: over-cap items first met, then the tail. */
  rest: T[];
  /** How many of `rest` were passed over while filling the opening. */
  deferred: number;
  /** True when the opening reached `window`. */
  full: boolean;
}

function positiveInt(n: number | undefined, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/**
 * Walk `ranked` in order. An item joins the opening while its author is
 * under the cap; otherwise it is deferred and the walk continues to the next
 * author. The walk stops when the opening is full; whatever is left keeps
 * its place after the deferred items it outranks.
 */
export function splitOpening<T>(
  ranked: readonly T[],
  authorOf: (item: T) => string,
  options: OpeningOptions = {}
): Opening<T> {
  const cap = positiveInt(options.cap, RECIPE_FEED_AUTHOR_CAP);
  const window = positiveInt(options.window, RECIPE_FEED_CAP_WINDOW);
  const opening: T[] = [];
  const rest: T[] = [];
  const perAuthor = new Map<string, number>();
  let deferred = 0;
  let i = 0;
  for (; i < ranked.length && opening.length < window; i++) {
    const item = ranked[i];
    const author = authorOf(item);
    const n = perAuthor.get(author) ?? 0;
    if (n < cap) {
      perAuthor.set(author, n + 1);
      opening.push(item);
    } else {
      rest.push(item);
      deferred++;
    }
  }
  for (; i < ranked.length; i++) rest.push(ranked[i]);
  return { opening, rest, deferred, full: opening.length >= window };
}

export interface ArrangedFeed<T> {
  /** What to show, in order. */
  visible: T[];
  /**
   * Recipes loaded but not shown yet: they are over the cap for the block
   * still being filled, and wait for the next block (or for the source to run
   * out). Load more to place them.
   */
  held: number;
}

/**
 * The feed as shown: blocks of `window` cards, each with at most `cap` per
 * author, all the way down. A recipe over the cap for its block isn't
 * dropped: it moves to the next block, ahead of anything it outranks.
 *
 * The last block may be short while more can be loaded: it shows the recipes
 * that fit, and holds the over-cap ones for the blocks after it. Once the
 * source is exhausted (`sourceExhausted`) the held recipes follow in ranking
 * order, so nothing is lost and a prolific author's catalog is all reachable.
 *
 * Stable under load more: results arrive in ranking order (older pages last),
 * so new items can only extend the last block, never change one already
 * shown. What is on screen is always a prefix of what comes next.
 *
 * Recipes can also arrive above what's on screen, while the first page comes
 * in. A card in `onScreen` is then never held: it follows the short block.
 */
export function arrangeFeed<T>(
  ranked: readonly T[],
  authorOf: (item: T) => string,
  options: OpeningOptions & { sourceExhausted?: boolean; onScreen?: ReadonlySet<T> } = {}
): ArrangedFeed<T> {
  const cap = positiveInt(options.cap, RECIPE_FEED_AUTHOR_CAP);
  const window = positiveInt(options.window, RECIPE_FEED_CAP_WINDOW);
  const visible: T[] = [];
  let queue: readonly T[] = ranked;
  while (queue.length > 0) {
    const { opening: block, rest, full } = splitOpening(queue, authorOf, { cap, window });
    visible.push(...block);
    if (full) {
      queue = rest;
      continue;
    }
    // A short block: everything left is over the cap for it.
    if (options.sourceExhausted) return { visible: [...visible, ...rest], held: 0 };
    const kept = rest.filter((item) => options.onScreen?.has(item));
    return { visible: [...visible, ...kept], held: rest.length - kept.length };
  }
  return { visible, held: 0 };
}
