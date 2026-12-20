/**
 * Has this event already reached a relay? A relay can take a post without the
 * answer getting back to us, so this is asked before saying it wasn't sent.
 */
import type NDK from '@nostr-dev-kit/ndk';
import {
  NDKRelaySet,
  NDKSubscriptionCacheUsage,
  type NDKEvent,
  type NDKRelay
} from '@nostr-dev-kit/ndk';

const TIMEOUT_MS = 8000;
/** How long a relay may take to connect before it counts as unreachable. */
const CONNECT_MS = 4000;
const TICK_MS = 50;
/** NDKRelayStatus.CONNECTED; higher values are authentication states. */
const CONNECTED = 5;

export interface SentLookup {
  found: NDKEvent | null;
  /** Every relay we could connect to answered, so "not found" means something. */
  answered: boolean;
}

export async function findSent(
  ndk: NDK,
  id: string,
  urls: string[],
  timeoutMs = TIMEOUT_MS
): Promise<SentLookup> {
  if (!urls.length) return { found: null, answered: false };
  const relays = NDKRelaySet.fromRelayUrls(urls, ndk);
  return new Promise((resolve) => {
    const refused = new Set<string>();
    const started = Date.now();
    // Not the cache: it holds our own posts whether or not a relay took them.
    const sub = ndk.subscribe(
      { ids: [id] },
      {
        closeOnEose: false,
        groupable: false,
        cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
      },
      relays,
      false
    );
    const finish = (result: SentLookup) => {
      clearInterval(timer);
      sub.stop();
      resolve(result);
    };
    sub.on('event', (event: NDKEvent, relay?: NDKRelay) => {
      // No relay: our own publish echoed locally.
      if (relay && event.id === id) finish({ found: event, answered: true });
    });
    sub.on('closed', (relay: NDKRelay) => refused.add(relay.url));
    const timer = setInterval(() => {
      const waited = Date.now() - started;
      const eosed = new Set([...sub.eosesSeen].map((r) => r.url));
      const silent = [...relays.relays].filter(
        (r) => !eosed.has(r.url) && (refused.has(r.url) || r.status >= CONNECTED)
      );
      const connecting = [...relays.relays].some(
        (r) => !eosed.has(r.url) && r.status < CONNECTED && waited < CONNECT_MS
      );
      const waiting = connecting || silent.some((r) => !refused.has(r.url));
      if (waiting && waited < timeoutMs) return;
      finish({ found: null, answered: eosed.size > 0 && silent.length === 0 });
    }, TICK_MS);
    void sub.start();
  });
}
