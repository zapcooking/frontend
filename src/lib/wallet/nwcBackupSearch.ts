/**
 * Finds a wallet connection backed up to Nostr by this app or another one.
 *
 * Sidecar and Wisp save the same thing we do: a kind 30078 record holding the
 * connection string, encrypted to the account's own key. Only the `d` tag
 * differs. Theirs are read here, never written or deleted.
 */
import type { NDKEvent, NDKFilter } from '@nostr-dev-kit/ndk';
import { outboxKey, outboxRelayUrls } from '$lib/outboxRelays';

export const NWC_BACKUP_EVENT_KIND = 30078;
export const NWC_BACKUP_D_TAG = 'zapcooking-nwc-backup';

const APPS: Record<string, string> = {
  [NWC_BACKUP_D_TAG]: 'zap.cooking',
  'sidecar:nwc-backup': 'Sidecar',
  'nwc-wallet-backup': 'Wisp'
};

const RELAY_TIMEOUT_MS = 6000;

export interface NwcBackup {
  event: NDKEvent;
  /** The app that saved it. */
  app: string;
  /** Saved by zap.cooking. */
  ours: boolean;
}

const tag = (e: NDKEvent, name: string) => e.tags?.find((t) => t[0] === name)?.[1];

/**
 * The backups worth opening, best first: ours, then the others, newest first.
 * An empty record, or one marked deleted, is a deleted backup. Being the newest
 * for its app, it also rules out older copies that some relay kept.
 */
export function pickNwcBackups(events: Iterable<NDKEvent>, pubkey: string): NwcBackup[] {
  const newest = new Map<string, NDKEvent>();
  for (const e of events) {
    const d = tag(e, 'd');
    if (e.pubkey !== pubkey || !d || !Object.hasOwn(APPS, d)) continue;
    const seen = newest.get(d);
    if (!seen || e.created_at! > seen.created_at!) newest.set(d, e);
  }
  return [...newest]
    .filter(([, e]) => e.content && !e.tags.some((t) => t[0] === 'deleted'))
    .map(([d, event]) => ({ event, app: APPS[d], ours: d === NWC_BACKUP_D_TAG }))
    .sort((a, b) => Number(b.ours) - Number(a.ours) || b.event.created_at! - a.event.created_at!);
}

/**
 * Ask the account's own write relays and the app's relays. Other apps publish to
 * the former, which this app may not otherwise be connected to.
 *
 * `complete` is false when a relay didn't answer, or the account's relay list
 * couldn't be read: finding nothing then doesn't mean there is nothing.
 * `graceMs`: once a backup is found, how long the other relays still get.
 */
export async function findNwcBackups(
  pubkey: string,
  { graceMs = RELAY_TIMEOUT_MS }: { graceMs?: number } = {}
): Promise<{ backups: NwcBackup[]; complete: boolean }> {
  const { ndk, ndkReady, getCurrentRelays } = await import('$lib/nostr');
  const { get } = await import('svelte/store');
  const { discoverOwnWriteRelays } = await import('$lib/savedList');
  const { relaySetForUrls } = await import('$lib/nip65Routing');
  await ndkReady;
  const instance = get(ndk);

  const filter: NDKFilter = {
    kinds: [NWC_BACKUP_EVENT_KIND as number],
    authors: [pubkey],
    '#d': Object.keys(APPS)
  };
  const events: NDKEvent[] = [];
  const asked = new Set<string>();
  let complete = true;
  let onFound = () => {};

  const ask = async (url: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const relaySet = await relaySetForUrls(instance, [url]);
      if (!relaySet) throw new Error('unusable relay');
      const found = await Promise.race([
        instance.fetchEvents(filter, { closeOnEose: true, groupable: false }, relaySet),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('no answer')), RELAY_TIMEOUT_MS);
        })
      ]);
      events.push(...found);
      if (pickNwcBackups(events, pubkey).length > 0) onFound();
    } catch {
      complete = false;
    } finally {
      clearTimeout(timer);
    }
  };
  const askAll = (own: string[], app: string[]) =>
    Promise.all(
      outboxRelayUrls({ own, recipients: [], app })
        .filter((u) => !asked.has(outboxKey(u)) && asked.add(outboxKey(u)))
        .map(ask)
    );

  const everyone = Promise.all([
    askAll([], getCurrentRelays()),
    discoverOwnWriteRelays(pubkey)
      .catch(() => ({ status: 'unknown' }) as const)
      .then((own) => {
        if (own.status === 'known') return askAll(own.write, []);
        complete = false;
      })
  ]);
  let grace: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise<void>((resolve) => {
    onFound = () => (grace ??= setTimeout(resolve, graceMs));
  });
  await Promise.race([everyone, enough]);
  clearTimeout(grace);
  return { backups: pickNwcBackups(events, pubkey), complete };
}
