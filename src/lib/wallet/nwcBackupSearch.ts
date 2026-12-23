/**
 * Finds a wallet connection backed up to Nostr by this app or another one.
 *
 * Sidecar and Wisp save the same thing we do: a kind 30078 record holding the
 * connection string, encrypted to the account's own key. Only the `d` tag
 * differs. Theirs are read here, never written or deleted.
 */
import type { Filter } from 'nostr-tools';
import { Relay } from 'nostr-tools/relay';
import { outboxKey, outboxRelayUrls } from '$lib/outboxRelays';

export const NWC_BACKUP_EVENT_KIND = 30078;
export const NWC_BACKUP_D_TAG = 'zapcooking-nwc-backup';

const APPS: Record<string, string> = {
  [NWC_BACKUP_D_TAG]: 'zap.cooking',
  'sidecar:nwc-backup': 'Sidecar',
  'nwc-wallet-backup': 'Wisp'
};

const RELAY_TIMEOUT_MS = 6000;

export interface BackupEvent {
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
}

export interface NwcBackup {
  event: BackupEvent;
  /** The app that saved it. */
  app: string;
  /** Saved by zap.cooking. */
  ours: boolean;
}

const tag = (e: BackupEvent, name: string) => e.tags.find((t) => t[0] === name)?.[1];

/**
 * The backups worth opening, best first: ours, then the others, newest first.
 * An empty record, or one marked deleted, is a deleted backup. Being the newest
 * for its app, it also rules out older copies that some relay kept.
 */
export function pickNwcBackups(events: Iterable<BackupEvent>, pubkey: string): NwcBackup[] {
  const newest = new Map<string, BackupEvent>();
  for (const e of events) {
    const d = tag(e, 'd');
    if (e.pubkey !== pubkey || !d || !Object.hasOwn(APPS, d)) continue;
    const seen = newest.get(d);
    if (!seen || e.created_at > seen.created_at) newest.set(d, e);
  }
  return [...newest]
    .filter(([, e]) => e.content && !e.tags.some((t) => t[0] === 'deleted'))
    .map(([d, event]) => ({ event, app: APPS[d], ours: d === NWC_BACKUP_D_TAG }))
    .sort((a, b) => Number(b.ours) - Number(a.ours) || b.event.created_at - a.event.created_at);
}

/**
 * Everything one relay has for `filter`, or null if it didn't finish answering.
 * Not through NDK: it reads its local cache first, which can hold a backup since
 * deleted, and it can call a request finished on the word of other relays.
 */
function askRelay(url: string, filter: Filter): Promise<BackupEvent[] | null> {
  return new Promise((resolve) => {
    const events: BackupEvent[] = [];
    let relay: Relay | undefined;
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(answered ? events : null);
      relay?.close();
    };
    const timer = setTimeout(() => finish(false), RELAY_TIMEOUT_MS);
    Relay.connect(url).then(
      (r) => {
        relay = r;
        if (done) return r.close();
        r.subscribe([filter], {
          eoseTimeout: RELAY_TIMEOUT_MS + 1000, // ours ends first: that one counts as an answer
          onevent: (e) => void events.push(e),
          oneose: () => finish(true),
          onclose: () => finish(false)
        });
      },
      () => finish(false)
    );
  });
}

/**
 * Ask the account's own write relays and the app's relays. Other apps publish to
 * the former, which this app may not otherwise be connected to.
 *
 * `complete` is false when a relay didn't answer, or the account's relay list
 * couldn't be read: finding nothing then doesn't mean there is nothing.
 * `answered` asks less: the list was read and at least one relay answered. One dead
 * relay in someone's list is common, and shouldn't silence a warning for good.
 * `graceMs`: once a backup is found, how long the other relays still get. By
 * default all of them are waited for, as a slow one may know it was deleted.
 */
export async function findNwcBackups(
  pubkey: string,
  { graceMs }: { graceMs?: number } = {}
): Promise<{ backups: NwcBackup[]; complete: boolean; answered: boolean }> {
  const { getCurrentRelays } = await import('$lib/nostr');
  const { discoverOwnWriteRelays } = await import('$lib/savedList');

  const filter: Filter = {
    kinds: [NWC_BACKUP_EVENT_KIND],
    authors: [pubkey],
    '#d': Object.keys(APPS)
  };
  const events: BackupEvent[] = [];
  const asked = new Set<string>();
  let complete = true;
  let listRead = false;
  let someAnswered = false;
  let grace: ReturnType<typeof setTimeout> | undefined;

  await new Promise<void>((resolve, reject) => {
    const ask = async (url: string) => {
      const found = await askRelay(url, filter);
      if (!found) complete = false;
      else {
        someAnswered = true;
        events.push(...found);
      }
      if (graceMs !== undefined && !grace && pickNwcBackups(events, pubkey).length > 0) {
        grace = setTimeout(resolve, graceMs);
      }
    };
    const askAll = (own: string[], app: string[]) =>
      Promise.all(
        outboxRelayUrls({ own, recipients: [], app }, Infinity)
          .filter((u) => !asked.has(outboxKey(u)) && asked.add(outboxKey(u)))
          .map(ask)
      );
    Promise.all([
      askAll([], getCurrentRelays()),
      discoverOwnWriteRelays(pubkey)
        .catch(() => ({ status: 'unknown' }) as const)
        .then((own) => {
          listRead = own.status === 'known';
          if (own.status === 'known') return askAll(own.write, []);
          complete = false;
        })
    ]).then(() => resolve(), reject);
  });
  clearTimeout(grace);
  return { backups: pickNwcBackups(events, pubkey), complete, answered: listRead && someAnswered };
}
