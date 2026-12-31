/**
 * Finds one post by id for the note page.
 *
 * In order: the post the reader just opened from a list; the app's relays
 * plus the link's own hints; then, if those are slow or don't have it, the
 * Fresh feed's relay, more public relays, the author's own relays and copies
 * inside reposts. It keeps listening after `missing`, so a late answer still
 * counts, until the caller stops it.
 */
import { NDKEvent, NDKRelaySet, NDKRelayStatus } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKSubscription } from '@nostr-dev-kit/ndk';
import { isBlockedEvent } from '$lib/blockedAccounts';
import { FreshClient } from '$lib/freshFeed/relay';
import { isValidRelayHint } from '$lib/relayHints';
import { getOutboxRelays } from '$lib/relayListCache';
import { fetchEventViaRepostEmbed, repostLookupRelayUrls } from '$lib/repostEmbed';
import { rememberedNote } from '$lib/shownNotes';

/** Ask further afield after this long, or sooner once the app's relays say no. */
export const WIDEN_AFTER_MS = 2500;
/** Say it's missing after this long, though some relays haven't answered. */
export const GIVE_UP_MS = 10_000;
const CHECK_MS = 250;
const MAX_AUTHOR_RELAYS = 4;

export interface NoteRef {
  id: string;
  hints?: string[];
  author?: string;
}

/**
 * `nowhere`: every relay replied, and none has it. `unsure`: some never
 * replied. `unreached`: no relay could be connected to at all, so the trouble
 * is on this side (offline, blocked, or the browser is out of connections; it
 * doesn't tell a page which).
 */
export type WhyMissing = 'nowhere' | 'unsure' | 'unreached';

export interface NoteLookupHandlers {
  found: (event: NDKEvent) => void;
  missing: (why: WhyMissing) => void;
}

/** Starts the lookup; returns what stops it. `found` is called at most once. */
export function findNote(ndk: NDK, ref: NoteRef, on: NoteLookupHandlers): () => void {
  const inHand = rememberedNote(ref.id);
  if (inHand) {
    // Not at once: the page starts this from a reactive block, and Svelte
    // doesn't rerun what it worked out earlier in the same pass.
    let wanted = true;
    queueMicrotask(() => wanted && on.found(inHand));
    return () => {
      wanted = false;
    };
  }

  const subs: NDKSubscription[] = [];
  let over = false;
  let widened = false;
  let looking = 0;
  let saidMissing = false;
  let freshReached = false;
  const fresh = new FreshClient();

  const stop = () => {
    if (over) return;
    over = true;
    clearTimeout(widenTimer);
    clearTimeout(giveUpTimer);
    clearInterval(checkTimer);
    fresh.close();
    for (const sub of subs) {
      try {
        // Without this, NDK leaves the request open on every relay that
        // hasn't finished answering.
        sub.closeOnEose = true;
        sub.stop();
      } catch {
        // NDK subscriptions can throw on repeated stop.
      }
    }
  };

  const take = (event: NDKEvent | null | undefined) => {
    if (over || !event || event.id !== ref.id) return;
    stop();
    on.found(event);
  };

  const poolUrls = (): string[] => {
    try {
      return Array.from(ndk.pool?.relays?.keys?.() ?? []);
    } catch {
      return [];
    }
  };

  const poolRelays = () => {
    try {
      return Array.from(ndk.pool?.relays?.values?.() ?? []);
    } catch {
      return [];
    }
  };
  const connected = () => poolRelays().some((relay) => relay.status >= NDKRelayStatus.CONNECTED);
  const reachedAny = () =>
    freshReached || connected() || subs.some((sub) => sub.eosesSeen.size > 0);

  const listen = (urls?: string[]) => {
    let set: NDKRelaySet | undefined;
    try {
      if (urls?.length) set = NDKRelaySet.fromRelayUrls(urls, ndk, true);
    } catch {
      // The app's own relays, then.
    }
    const sub = ndk.subscribe({ ids: [ref.id] }, { closeOnEose: false, groupable: false }, set);
    subs.push(sub);
    sub.on('event', take);
    return sub;
  };

  /** NDK's own `eose` can come before every relay has answered. */
  const allAnswered = () =>
    subs.every((sub) => {
      const asked = sub.relayFilters?.size ?? 0;
      return asked > 0 && sub.eosesSeen.size >= asked;
    });

  const giveUp = (why: WhyMissing) => {
    if (over || saidMissing) return;
    saidMissing = true;
    clearInterval(checkTimer);
    clearTimeout(giveUpTimer);
    on.missing(why);
  };

  const look = async (job: () => Promise<void>) => {
    looking++;
    try {
      await job();
    } catch {
      // One place that can't be asked doesn't end the search.
    } finally {
      looking--;
    }
  };

  const widen = () => {
    if (over || widened) return;
    widened = true;
    clearTimeout(widenTimer);
    const more = repostLookupRelayUrls(poolUrls());
    listen(more);
    void look(async () => {
      try {
        await fresh.connection();
        freshReached = true;
        const raw = await fresh.note(ref.id);
        if (raw && !isBlockedEvent(raw)) take(new NDKEvent(ndk, raw));
      } finally {
        fresh.close();
      }
    });
    void look(async () => take(await fetchEventViaRepostEmbed(ndk, ref.id, undefined, more)));
    const { author } = ref;
    if (author) {
      void look(async () => {
        const own = (await getOutboxRelays(author))
          .filter((url) => isValidRelayHint(url) && !more.includes(url))
          .slice(0, MAX_AUTHOR_RELAYS);
        if (!over && own.length) listen(own);
      });
    }
  };

  const widenTimer = setTimeout(widen, WIDEN_AFTER_MS);
  const giveUpTimer = setTimeout(() => giveUp(reachedAny() ? 'unsure' : 'unreached'), GIVE_UP_MS);
  const checkTimer = setInterval(() => {
    if (!allAnswered()) return;
    if (!widened) widen();
    else if (looking === 0) giveUp('nowhere');
  }, CHECK_MS);

  // A relay set is asked on its own, so hints go on top of the app's relays.
  // With no relays to read yet, NDK's default beats the hints alone.
  // With none connected (a cold start, or Try again), NDK's default asks no
  // one, so they're named: that reopens the failed ones, and each is asked as
  // it connects.
  const pool = poolUrls();
  const hints = ref.hints ?? [];
  const named = pool.length > 0 && (hints.length > 0 || !connected());
  listen(named ? [...new Set([...pool, ...hints])] : undefined);

  return stop;
}
