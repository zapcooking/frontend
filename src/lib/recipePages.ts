import {
  NDKSubscriptionCacheUsage,
  type NDKEvent,
  type NDKFilter,
  type NDKSubscription
} from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

/**
 * How /recipes asks for every page, the first one included: relays only.
 *
 * NDK also keeps the recipes it has seen in this browser, and by default mixes
 * one or more of those into the answer, however old. The next page starts below
 * the oldest recipe received, so an old saved one made the list skip everything
 * between it and the last page. (/recipes keeps its own saved first page.)
 *
 * `groupable: false` sends the request at once. NDK otherwise holds it for up
 * to 100 ms to combine it with similar ones, and there are none to wait for.
 */
export const RECIPE_PAGE_OPTIONS = {
  closeOnEose: true,
  cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
  groupable: false
};

/** Some relays never say they have finished. Don't wait for them forever. */
export const RECIPE_PAGE_TIMEOUT_MS = 8000;

/**
 * Ask for one page of older recipes. `onEvent` gets each one as it arrives.
 *
 * Resolves true when the relays said they had finished, false when time ran out
 * first. Only the first can mean there is nothing older.
 */
export function fetchRecipePage(
  ndk: Pick<NDK, 'subscribe'>,
  filter: NDKFilter,
  onEvent: (event: NDKEvent) => void
): Promise<boolean> {
  return new Promise((resolve) => {
    let sub: NDKSubscription | null = ndk.subscribe(filter, RECIPE_PAGE_OPTIONS);
    const finish = (answered: boolean) => {
      if (!sub) return;
      const finished = sub;
      sub = null;
      clearTimeout(timeout);
      resolve(answered);
      finished.stop();
    };
    const timeout = setTimeout(() => finish(false), RECIPE_PAGE_TIMEOUT_MS);
    sub.on('event', onEvent);
    sub.on('eose', () => finish(true));
  });
}
