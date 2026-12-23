/**
 * Reads the current version of the cook's own addressable events from relays,
 * and says plainly when it can't. Used before Dinner changes saves over a meal
 * plan or a grocery list: a slow or missing relay must never look like "there
 * is nothing there", or an old version like the current one.
 *
 * NDK's `eose` isn't enough for that: it fires once about half the relays have
 * answered. This follows each relay instead. The cook's write relays decide,
 * because every client saves there; other connected relays can only add a
 * newer version.
 */
import type NDK from '@nostr-dev-kit/ndk';
import {
  NDKRelaySet,
  NDKSubscriptionCacheUsage,
  type NDKEvent,
  type NDKFilter,
  type NDKRelay
} from '@nostr-dev-kit/ndk';
import { NON_LIST_RELAYS, outboxKey } from '$lib/outboxRelays';
import { getOutboxRelays } from '$lib/relayListCache';

const TIMEOUT_MS = 10000;
/** How long a relay may take to connect before it counts as unreachable. */
const CONNECT_MS = 4000;
/** Extra wait for relays that aren't the cook's write relays. */
const OTHERS_MS = 1000;
const TICK_MS = 50;
/** NDKRelayStatus.CONNECTED; higher values are authentication states. */
const CONNECTED = 5;

/** Refuse these records, so having none proves nothing. nostr.wine takes them from paying members. */
const REFUSE = new Set(NON_LIST_RELAYS.map(outboxKey));

/** `empty`: it answered "nothing", but is known to refuse these records. */
export type RelayState = 'answered' | 'empty' | 'refused' | 'waiting' | 'unreachable';

/**
 * Can these answers be trusted? Every write relay we're connected to must
 * have answered, and so must at least half of all of them. An `empty` one
 * counts as neither: it's as if the cook didn't have it.
 */
export function verdict(writeRelays: readonly RelayState[]): 'confirmed' | 'wait' | 'unconfirmed' {
  if (writeRelays.includes('waiting')) return 'wait';
  const counted = writeRelays.filter((s) => s !== 'empty');
  const answered = counted.filter((s) => s === 'answered').length;
  return answered >= 1 && answered * 2 >= counted.length ? 'confirmed' : 'unconfirmed';
}

export type RecheckResult =
  | { status: 'confirmed'; /** Newest event per d-tag. */ events: Map<string, NDKEvent> }
  | { status: 'unconfirmed' };

function isNewer(a: NDKEvent, b: NDKEvent | undefined): boolean {
  if (!b) return true;
  const at = a.created_at ?? 0;
  const bt = b.created_at ?? 0;
  // NIP-01: with equal dates, relays keep the lowest id.
  return at > bt || (at === bt && a.id < b.id);
}

export async function readCurrent(
  ndk: NDK,
  pubkey: string,
  filter: Pick<NDKFilter, 'kinds' | 'limit'> & { '#d'?: string[] },
  timeoutMs = TIMEOUT_MS
): Promise<RecheckResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'unconfirmed' };
  }
  const outbox = await getOutboxRelays(pubkey);
  const poolUrls = [...(ndk.explicitRelayUrls ?? []), ...(ndk.pool?.relays?.keys() ?? [])];
  const writeUrls = outbox.length ? outbox : (ndk.explicitRelayUrls ?? []);
  if (!writeUrls.length) return { status: 'unconfirmed' };
  // The relay objects carry the normalized url, so compare those.
  const writes = [...NDKRelaySet.fromRelayUrls(writeUrls, ndk).relays];
  const all = NDKRelaySet.fromRelayUrls([...new Set([...writeUrls, ...poolUrls])], ndk);

  return new Promise((resolve) => {
    const events = new Map<string, NDKEvent>();
    const refused = new Set<string>();
    /** Sent at least one of the cook's records. */
    const found = new Set<string>();
    const started = Date.now();
    let settledAt = 0;
    const sub = ndk.subscribe(
      { ...filter, authors: [pubkey] },
      {
        closeOnEose: false,
        groupable: false,
        cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
      },
      all,
      false
    );
    const stateOf = (relay: NDKRelay): RelayState => {
      if ([...sub.eosesSeen].some((r) => r.url === relay.url)) {
        return REFUSE.has(outboxKey(relay.url)) && !found.has(relay.url) ? 'empty' : 'answered';
      }
      if (refused.has(relay.url)) return 'refused';
      if (relay.status >= CONNECTED || Date.now() - started < CONNECT_MS) return 'waiting';
      return 'unreachable';
    };
    const finish = (result: RecheckResult) => {
      clearInterval(timer);
      sub.stop();
      resolve(result);
    };
    const check = () => {
      const now = Date.now();
      const v = verdict(writes.map(stateOf));
      if (v === 'unconfirmed' || now - started >= timeoutMs) {
        // Out of time with the write relays settled is still a good answer.
        return finish(v === 'confirmed' ? { status: v, events } : { status: 'unconfirmed' });
      }
      if (v !== 'confirmed') return;
      settledAt ||= now;
      const othersDone = [...all.relays].every((r) => stateOf(r) !== 'waiting');
      if (othersDone || now - settledAt >= OTHERS_MS) finish({ status: 'confirmed', events });
    };
    const take = (event: NDKEvent | undefined, relay?: NDKRelay) => {
      // No relay: our own publish echoed locally, which no relay may have accepted.
      if (!relay || event?.pubkey !== pubkey) return;
      found.add(relay.url);
      const d = event.tags.find((t) => t[0] === 'd')?.[1];
      if (d && isNewer(event, events.get(d))) events.set(d, event);
    };
    // NDK sends `event` once per record; every later relay's copy is only `event:dup`.
    const byId = new Map<string, NDKEvent>();
    sub.on('event', (event: NDKEvent, relay?: NDKRelay) => {
      byId.set(event.id, event);
      take(event, relay);
    });
    sub.on('event:dup', (id: string, relay?: NDKRelay) => take(byId.get(id), relay));
    sub.on('closed', (relay: NDKRelay) => refused.add(relay.url));
    const timer = setInterval(check, TICK_MS);
    void sub.start();
  });
}
