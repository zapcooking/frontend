/**
 * Reads every record of one kind that the signed-in cook has saved, and says
 * whether the answer can be trusted to be all of them.
 *
 * Each relay is read separately, page by page. Relays cap how much they send
 * at once, so one request can miss older records; and NDK's own fetch treats
 * about half the relays answering, or none in time, as a finished read.
 */
import type NDK from '@nostr-dev-kit/ndk';
import {
  NDKRelaySet,
  NDKRelayStatus,
  NDKSubscriptionCacheUsage,
  type NDKEvent,
  type NDKFilter,
  type NDKRelay
} from '@nostr-dev-kit/ndk';
import { getOutboxRelays } from '$lib/relayListCache';

/** Asked for per page. Relays may send fewer. */
const PAGE_SIZE = 500;
/** Far more than anyone should have: stops a relay that ignores `until`. */
const MAX_PAGES = 100;
/** A connected relay that sends nothing for this long has failed. */
const SILENT_MS = 10000;
const CONNECT_MS = 4000;
/** Once enough relays are read, how long the rest get: connected, or not. */
const SLOW_GRACE_MS = 3000;
const DOWN_GRACE_MS = 1000;

export interface OwnRecords {
  /** The newest version of each record found, even when the read isn't complete. */
  events: NDKEvent[];
  /**
   * True when at least half the cook's write relays were read to the end.
   * Apps save to all of them, so any one of them should hold everything.
   */
  complete: boolean;
}

function isNewer(a: NDKEvent, b: NDKEvent | undefined): boolean {
  if (!b) return true;
  const [at, bt] = [a.created_at ?? 0, b.created_at ?? 0];
  // NIP-01: with equal dates, the lowest id wins.
  return at > bt || (at === bt && a.id < b.id);
}

/** One request to one relay. Null when it refused, went quiet or was stopped. */
function readPage(
  ndk: NDK,
  relay: NDKRelay,
  filter: NDKFilter,
  signal: AbortSignal
): Promise<NDKEvent[] | null> {
  return new Promise((resolve) => {
    const events: NDKEvent[] = [];
    const sub = ndk.subscribe(
      filter,
      { closeOnEose: false, groupable: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
      new NDKRelaySet(new Set([relay]), ndk),
      false
    );
    const finish = (result: NDKEvent[] | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      sub.stop();
      resolve(result);
    };
    const stop = () => finish(null);
    let timer = setTimeout(stop, SILENT_MS);
    signal.addEventListener('abort', stop);
    sub.on('event', (event: NDKEvent, from?: NDKRelay) => {
      // No relay: our own save echoed locally, which no relay may have accepted.
      if (!from) return;
      clearTimeout(timer);
      timer = setTimeout(stop, SILENT_MS);
      events.push(event);
    });
    sub.on('eose', () => finish(events));
    sub.on('closed', stop);
    void sub.start();
  });
}

export async function readOwnRecords(ndk: NDK, pubkey: string, kind: number): Promise<OwnRecords> {
  const newest = new Map<string, NDKEvent>();
  const outbox = await getOutboxRelays(pubkey);
  const urls = outbox.length ? outbox : (ndk.explicitRelayUrls ?? []);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (offline || !urls.length) return { events: [], complete: false };

  const relays = [...NDKRelaySet.fromRelayUrls(urls, ndk).relays];
  const stopped = new AbortController();
  const { signal } = stopped;
  const isConnected = (relay: NDKRelay) => relay.status >= NDKRelayStatus.CONNECTED;

  async function connected(relay: NDKRelay): Promise<boolean> {
    const started = Date.now();
    while (!isConnected(relay)) {
      if (signal.aborted || Date.now() - started >= CONNECT_MS) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  /** True when the relay was read all the way back. */
  async function readAll(relay: NDKRelay): Promise<boolean> {
    if (!(await connected(relay))) return false;
    const seen = new Set<string>();
    let largest = 0;
    let until: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const filter: NDKFilter = { kinds: [kind], authors: [pubkey], limit: PAGE_SIZE };
      if (until !== undefined) filter.until = until;
      const events = await readPage(ndk, relay, filter, signal);
      if (!events) return false;
      if (!events.length) return true;

      let oldest = Infinity;
      let foundNew = false;
      for (const event of events) {
        oldest = Math.min(oldest, event.created_at ?? 0);
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        foundNew = true;
        const d = event.tags.find((t) => t[0] === 'd')?.[1];
        if (d && event.pubkey === pubkey && isNewer(event, newest.get(d))) newest.set(d, event);
      }
      // A smaller page than the relay is able to send is its last.
      if (events.length < largest) return true;
      largest = Math.max(largest, events.length);
      // Ask for the oldest second again, since a page can end partway through
      // it. When that brings nothing new, move past it.
      until = foundNew ? oldest : oldest - 1;
    }
    return false;
  }

  let read = 0;
  await new Promise<void>((resolve) => {
    const pending = new Set(relays);
    for (const relay of relays) {
      void readAll(relay)
        .catch(() => false)
        .then((ok) => {
          pending.delete(relay);
          if (ok) read += 1;
          if (!pending.size) resolve();
          else if (read * 2 >= relays.length) {
            setTimeout(resolve, [...pending].some(isConnected) ? SLOW_GRACE_MS : DOWN_GRACE_MS);
          }
        });
    }
  });
  const result = { events: [...newest.values()], complete: read > 0 && read * 2 >= relays.length };
  stopped.abort();
  return result;
}
