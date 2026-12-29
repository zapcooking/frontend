/**
 * Reads every record of one kind that the signed-in cook has saved, and says
 * whether the answer can be trusted to be all of them.
 *
 * Each relay is read separately, page by page. Relays cap how much they send
 * at once, so one request can miss older records; and NDK's own fetch treats
 * about half the relays answering, or none in time, as a finished read. A single
 * record takes one request: saves check it twice, and wait for the slowest relay.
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
import { standardRelays } from '$lib/consts';
import { NON_LIST_RELAYS, outboxKey } from '$lib/outboxRelays';
import { getOutboxRelays } from '$lib/relayListCache';

/** A cook's request to relays to delete their own records (NIP-09). */
const DELETION = 5;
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
  /** Whether that is all of them. See `isComplete`. */
  complete: boolean;
  /** The same, whether or not a connected relay went quiet. */
  enough: boolean;
  /** Connected relays that went quiet. */
  silent: string[];
  /** With `deletions`: date (seconds) of the cook's newest deletion of each record, by d-tag. */
  deletedAt: Map<string, number>;
  /** How far each of the cook's relays was read. */
  reads?: RelayRead[];
  /** With a single one of `dTags`: what each relay had of it, by address. */
  copies?: Map<string, RelayCopy>;
}

/** One relay's newest version of a record, and the date of its newest deletion there. */
export interface RelayCopy {
  event?: NDKEvent;
  deletedAt: number;
}

/** How far one write relay has been read. */
export interface RelayRead {
  url: string;
  /** Read all the way back. */
  done: boolean;
  /** It sent at least one of the cook's records. */
  found: boolean;
}

/** Refuse these records, so having none proves nothing. nostr.wine takes them from paying members. */
const REFUSE = new Set(NON_LIST_RELAYS.map(outboxKey));
/** The app's default relays that do store them. */
const STORE = new Set(standardRelays.map(outboxKey).filter((url) => !REFUSE.has(url)));

/**
 * Can these reads be trusted to have found every record?
 *
 * Apps save to all of the cook's write relays, so one relay that stores them
 * should hold everything. But some relays refuse these records, and they
 * answer "nothing" just like a relay whose cook has none.
 *
 * - Records were found: a relay that has none evidently doesn't store them, so
 *   it doesn't count. Half of the rest must be read to the end.
 * - Nothing was found: more than half must say so, or exactly half when one of
 *   them is a default relay known to store these records.
 */
export function isComplete(reads: readonly RelayRead[]): boolean {
  const mayStore = reads.filter((r) => r.found || !REFUSE.has(outboxKey(r.url)));
  if (mayStore.some((r) => r.found)) {
    const counted = mayStore.filter((r) => r.found || !r.done);
    const done = counted.filter((r) => r.done);
    return done.length > 0 && done.length * 2 >= counted.length;
  }
  const counted = mayStore.length ? mayStore : reads;
  const done = counted.filter((r) => r.done);
  if (done.length * 2 > counted.length) return true;
  return done.length * 2 === counted.length && done.some((r) => STORE.has(outboxKey(r.url)));
}

function isNewer(a: NDKEvent, b: NDKEvent | undefined): boolean {
  if (!b) return true;
  const [at, bt] = [a.created_at ?? 0, b.created_at ?? 0];
  // NIP-01: with equal dates, the lowest id wins.
  return at > bt || (at === bt && a.id < b.id);
}

/** One request to one relay: what it sent, or why it didn't finish. */
function readPage(
  ndk: NDK,
  relay: NDKRelay,
  filters: NDKFilter[],
  signal: AbortSignal,
  onEvent: (event: NDKEvent) => void
): Promise<NDKEvent[] | 'silent' | 'stopped'> {
  return new Promise((resolve) => {
    const events: NDKEvent[] = [];
    const sub = ndk.subscribe(
      filters,
      { closeOnEose: false, groupable: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
      new NDKRelaySet(new Set([relay]), ndk),
      false
    );
    const finish = (result: NDKEvent[] | 'silent' | 'stopped') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      sub.stop();
      resolve(result);
    };
    const stop = () => finish('stopped');
    const silent = () => finish('silent');
    let timer = setTimeout(silent, SILENT_MS);
    signal.addEventListener('abort', stop);
    sub.on('event', (event: NDKEvent, from?: NDKRelay) => {
      // No relay: our own save echoed locally, which no relay may have accepted.
      if (!from) return;
      clearTimeout(timer);
      timer = setTimeout(silent, SILENT_MS);
      events.push(event);
      onEvent(event);
    });
    sub.on('eose', () => finish(events));
    sub.on('closed', stop);
    void sub.start();
  });
}

/**
 * `everyRelay`: for checking before a save. Waits for every connected relay,
 * and isn't complete if one goes quiet: it may hold something the others don't.
 * `dTags`: read only these records. `deletions`: and the cook's deletions of them.
 * `also`: more relays the cook saves to. `accept`: false for an event to leave out.
 */
export async function readOwnRecords(
  ndk: NDK,
  pubkey: string,
  kind: number,
  {
    everyRelay = false,
    dTags,
    deletions = false,
    also = [],
    accept = () => true
  }: {
    everyRelay?: boolean;
    dTags?: string[];
    deletions?: boolean;
    also?: readonly string[];
    accept?: (event: NDKEvent) => boolean;
  } = {}
): Promise<OwnRecords> {
  const newest = new Map<string, NDKEvent>();
  const deletedAt = new Map<string, number>();
  const addresses = new Map(dTags?.map((d) => [`${kind}:${pubkey}:${d}`, d]));
  const outbox = await getOutboxRelays(pubkey);
  const urls = [...(outbox.length ? outbox : (ndk.explicitRelayUrls ?? []))];
  for (const url of also) {
    if (!urls.some((u) => outboxKey(u) === outboxKey(url))) urls.push(url);
  }
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (offline || !urls.length) {
    return { events: [], complete: false, enough: false, silent: [], deletedAt };
  }

  const relays = [...NDKRelaySet.fromRelayUrls(urls, ndk).relays];
  const stopped = new AbortController();
  const { signal } = stopped;
  const silent = new Set<string>();
  const copies = new Map<string, RelayCopy>();
  const copyOn = (relay: NDKRelay) => {
    const copy = copies.get(relay.url) ?? { deletedAt: 0 };
    copies.set(relay.url, copy);
    return copy;
  };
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
  async function readAll(relay: NDKRelay, read: RelayRead): Promise<boolean> {
    if (!(await connected(relay))) return false;
    const seen = new Set<string>();
    // As each one arrives, so a page that never finishes still counts.
    const keep = (event: NDKEvent) => {
      if (event.pubkey !== pubkey || !accept(event)) return;
      read.found = true;
      if (event.kind === DELETION) {
        for (const [name, value] of event.tags) {
          const d = name === 'a' ? addresses.get(value) : undefined;
          if (!d) continue;
          const at = event.created_at ?? 0;
          deletedAt.set(d, Math.max(at, deletedAt.get(d) ?? 0));
          const copy = copyOn(relay);
          copy.deletedAt = Math.max(at, copy.deletedAt);
        }
        return;
      }
      const d = event.tags.find((t) => t[0] === 'd')?.[1];
      if (d && isNewer(event, newest.get(d))) newest.set(d, event);
      if (d !== dTags?.[0]) return;
      const copy = copyOn(relay);
      if (isNewer(event, copy.event)) copy.event = event;
    };
    let largest = 0;
    let until: number | undefined;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page: NDKFilter = { authors: [pubkey], limit: PAGE_SIZE };
      if (until !== undefined) page.until = until;
      const filters: NDKFilter[] = [{ ...page, kinds: [kind] }];
      if (dTags) filters[0]['#d'] = dTags;
      if (deletions) filters.push({ ...page, kinds: [DELETION], '#a': [...addresses.keys()] });
      const events = await readPage(ndk, relay, filters, signal, keep);
      if (events === 'silent') silent.add(relay.url);
      if (typeof events === 'string') return false;
      if (!events.length) return true;
      // Relays send the newest first, so one finished answer has the newest version of a single record.
      if (dTags?.length === 1) return true;

      let oldest = Infinity;
      let foundNew = false;
      for (const event of events) {
        oldest = Math.min(oldest, event.created_at ?? 0);
        if (!seen.has(event.id)) foundNew = true;
        seen.add(event.id);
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

  const reads = relays.map((relay) => ({ url: relay.url, done: false, found: false }));
  await new Promise<void>((resolve) => {
    const pending = new Set(relays);
    let grace: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (!pending.size) return resolve();
      if (grace || !isComplete(reads)) return;
      if (everyRelay && [...pending].some(isConnected)) return;
      // Enough is known. Give the rest a moment, then look again: one of them
      // may have started sending records since.
      const wait = [...pending].some(isConnected) ? SLOW_GRACE_MS : DOWN_GRACE_MS;
      grace = setTimeout(() => {
        grace = undefined;
        if (!isComplete(reads)) return;
        // One may have connected since.
        if (everyRelay && [...pending].some(isConnected)) return;
        resolve();
      }, wait);
    };
    relays.forEach((relay, i) => {
      void readAll(relay, reads[i])
        .catch(() => false)
        .then((done) => {
          reads[i].done = done;
          pending.delete(relay);
          check();
        });
    });
  });
  const enough = isComplete(reads);
  const result = {
    events: [...newest.values()],
    complete: enough && !(everyRelay && silent.size > 0),
    enough,
    silent: [...silent],
    deletedAt,
    reads,
    copies: dTags?.length === 1 ? copies : undefined
  };
  stopped.abort();
  return result;
}
