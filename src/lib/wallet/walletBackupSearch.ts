/**
 * Finds wallet backups on relays: our Spark wallets, and wallet connections (NWC)
 * saved by this app or another one.
 *
 * Sidecar and Wisp save a connection as we do: a kind 30078 record holding the
 * connection string, encrypted to the account's own key. Only the `d` tag
 * differs. Theirs are read here, never written or deleted.
 */
import type { Filter } from 'nostr-tools';
import { Relay } from 'nostr-tools/relay';
import { outboxKey, outboxRelayUrls } from '$lib/outboxRelays';

export const NWC_BACKUP_EVENT_KIND = 30078;
export const NWC_BACKUP_D_TAG = 'zapcooking-nwc-backup';

/** Our Spark backups: the first is from before there was one per wallet, `prefix + walletId`. */
export const SPARK_BACKUP_D_TAG = 'spark-wallet-backup';
export const SPARK_BACKUP_D_TAG_PREFIX = `${SPARK_BACKUP_D_TAG}:`;

const APPS: Record<string, string> = {
  [NWC_BACKUP_D_TAG]: 'zap.cooking',
  'sidecar:nwc-backup': 'Sidecar',
  'nwc-wallet-backup': 'Wisp'
};

const RELAY_TIMEOUT_MS = 6000;

export interface BackupEvent {
  id?: string;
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

/** An empty record, or one marked deleted, is a deleted backup. */
export const isDeletedBackup = (e: BackupEvent) =>
  !e.content || e.tags.some((t) => t[0] === 'deleted');

/**
 * The newest record per `d` tag, without the deleted ones. A deletion is a record
 * too: being the newest, it rules out older copies that some relay kept.
 */
export function newestBackups(
  events: Iterable<BackupEvent>,
  pubkey: string,
  wants: (dTag: string) => boolean
): { dTag: string; event: BackupEvent }[] {
  const newest = new Map<string, BackupEvent>();
  for (const e of events) {
    const d = tag(e, 'd');
    if (e.pubkey !== pubkey || !d || !wants(d)) continue;
    const seen = newest.get(d);
    if (!seen || e.created_at > seen.created_at) newest.set(d, e);
  }
  return [...newest]
    .filter(([, e]) => !isDeletedBackup(e))
    .map(([dTag, event]) => ({ dTag, event }));
}

const isNwcTag = (d: string) => Object.hasOwn(APPS, d);
export const isSparkBackupTag = (d: string) =>
  d === SPARK_BACKUP_D_TAG || d.startsWith(SPARK_BACKUP_D_TAG_PREFIX);

/** The connections worth opening, best first: ours, then the others, newest first. */
export function pickNwcBackups(events: Iterable<BackupEvent>, pubkey: string): NwcBackup[] {
  return newestBackups(events, pubkey, isNwcTag)
    .map(({ dTag, event }) => ({ event, app: APPS[dTag], ours: dTag === NWC_BACKUP_D_TAG }))
    .sort((a, b) => Number(b.ours) - Number(a.ours) || b.event.created_at - a.event.created_at);
}

/**
 * Ask one relay. False if it didn't finish answering; `onEvent` may have been given
 * some records by then.
 * Not through NDK: it reads its local cache first, which can hold a backup since
 * deleted, and it can call a request finished on the word of other relays.
 */
export function askRelay(
  url: string,
  filters: Filter[],
  onEvent: (e: BackupEvent) => void,
  timeoutMs = RELAY_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let relay: Relay | undefined;
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(answered);
      relay?.close();
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    // With its own timeout, so a socket that never opens is closed: browsers open
    // one at a time per address, and the next try would wait behind it.
    Relay.connect(url, { timeout: timeoutMs }).then(
      (r) => {
        relay = r;
        if (done) return r.close();
        r.subscribe(filters, {
          eoseTimeout: timeoutMs + 1000, // ours ends first: that one counts as an answer
          onevent: (e) => {
            if (!done) onEvent(e);
          },
          oneose: () => finish(true),
          onclose: () => finish(false)
        });
      },
      () => finish(false)
    );
  });
}

export interface BackupsFound {
  /** Every wallet backup and deletion found so far. Pick from them with newestBackups. */
  events: BackupEvent[];
  /**
   * False when a relay didn't answer, or the account's relay list couldn't be read:
   * finding nothing then doesn't mean there is nothing, and what was found may have
   * been deleted since.
   */
  complete: boolean;
  /**
   * Asks less: the list was read and at least one relay answered. One dead relay in
   * someone's list is common, and shouldn't silence a warning for good.
   */
  answered: boolean;
}

export interface BackupSearch {
  /** What is known by now. `complete` stays false until every relay has answered. */
  soFar(): BackupsFound;
  /** Every relay has answered or run out of time. */
  done: Promise<BackupsFound>;
  /**
   * Once `pick` finds something, the other relays get `graceMs` more: a slow one may
   * know it was deleted. Resolves then, or when all are done.
   */
  soon(
    pick: (events: BackupEvent[]) => BackupEvent[],
    graceMs: number
  ): Promise<BackupsFound>;
}

/** How long a finished search still answers: from the check on opening the picker to the tap on Restore. */
const REUSE_MS = 30_000;
const searches = new Map<string, { search: BackupSearch; finishedAt?: number }>();

/** After saving or deleting one: what was found before no longer holds. */
export function forgetBackupSearch(pubkey: string): void {
  searches.delete(pubkey);
}

/**
 * Look for this account's wallet backups, on its own write relays and the app's.
 * Other apps publish to the former, which this app may not otherwise be connected to.
 *
 * Whoever asks while a search is running shares it: a second set of connections
 * would wait behind the first. A finished one is reused for a moment, but only when
 * every relay answered and there was something to find.
 */
export function searchWalletBackups(pubkey: string): BackupSearch {
  const known = searches.get(pubkey);
  if (known && (!known.finishedAt || Date.now() - known.finishedAt < REUSE_MS)) {
    return known.search;
  }
  const entry: { search: BackupSearch; finishedAt?: number } = { search: startSearch(pubkey) };
  searches.set(pubkey, entry);
  const settle = (keep: boolean) => {
    if (keep) entry.finishedAt = Date.now();
    else if (searches.get(pubkey) === entry) searches.delete(pubkey);
  };
  entry.search.done.then(
    ({ events, complete }) => settle(complete && events.some((e) => !isDeletedBackup(e))),
    () => settle(false)
  );
  return entry.search;
}

function startSearch(pubkey: string): BackupSearch {
  const filters: Filter[] = [
    {
      kinds: [NWC_BACKUP_EVENT_KIND],
      authors: [pubkey],
      '#d': [...Object.keys(APPS), SPARK_BACKUP_D_TAG]
    },
    // A relay can't be asked for tags that start with something, so for the Spark
    // wallets this gets the app data of every kind, and keeps the backups.
    { kinds: [NWC_BACKUP_EVENT_KIND], authors: [pubkey] }
  ];
  const events: BackupEvent[] = [];
  const seenAt = new Map<BackupEvent, number>();
  const watchers = new Set<() => void>();
  const asked = new Set<string>();
  let finished = false;
  let allAnswered = true;
  let someAnswered = false;
  let listRead = false;
  /** Read, or none seen where lists are kept: "none" from the others isn't proof. */
  let listSure = false;

  const soFar = (): BackupsFound => ({
    events: [...events],
    complete: finished && allAnswered && listSure,
    answered: listRead && someAnswered
  });

  const ask = async (url: string) => {
    const answered = await askRelay(url, filters, (e) => {
      const d = tag(e, 'd');
      if (!d || !(isNwcTag(d) || isSparkBackupTag(d))) return;
      events.push(e);
      seenAt.set(e, Date.now());
      for (const w of watchers) w();
    });
    if (answered) someAnswered = true;
    else allAnswered = false;
  };
  const askAll = (own: string[], app: string[]) =>
    Promise.all(
      outboxRelayUrls({ own, recipients: [], app }, Infinity)
        .filter((u) => !asked.has(outboxKey(u)) && asked.add(outboxKey(u)))
        .map(ask)
    );

  const done = (async () => {
    const { getCurrentRelays } = await import('$lib/nostr');
    const { discoverOwnWriteRelays } = await import('$lib/savedList');
    await Promise.all([
      askAll([], getCurrentRelays()),
      discoverOwnWriteRelays(pubkey)
        .catch(() => ({ status: 'unknown' }) as const)
        .then((own) => {
          listRead = own.status === 'known';
          listSure = own.status === 'known' && !own.withoutPurplepages;
          return own.status === 'known' ? askAll(own.write, []) : undefined;
        })
    ]);
    finished = true;
    return soFar();
  })();

  const soon: BackupSearch['soon'] = (pick, graceMs) =>
    new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = () => {
        clearTimeout(timer);
        watchers.delete(look);
        resolve(soFar());
      };
      const look = () => {
        if (timer) return;
        const picked = pick(events);
        if (!picked.length) return;
        // Counted from when it was found, which may be before this was asked for.
        const first = Math.min(...picked.map((e) => seenAt.get(e) ?? Date.now()));
        timer = setTimeout(end, Math.max(0, first + graceMs - Date.now()));
      };
      watchers.add(look);
      done.then(end, (e) => {
        clearTimeout(timer);
        watchers.delete(look);
        reject(e);
      });
      look();
    });

  return { soFar, done, soon };
}

/** When this app's own backups were made (unix seconds), as far as the relays said. */
export interface SavedBackups {
  /** Every relay answered: what isn't here doesn't exist. */
  complete: boolean;
  /** Their relay list was read, and a relay answered: looked for, if not everywhere. */
  answered: boolean;
  nwc?: number;
  /** By wallet id. */
  spark: Record<string, number>;
  /** From before a Spark backup said which wallet it is of. */
  olderSpark?: number;
}

export async function savedBackups(pubkey: string): Promise<SavedBackups> {
  const { events, complete, answered } = await searchWalletBackups(pubkey).done;
  const saved: SavedBackups = { complete, answered, spark: {} };
  for (const { dTag, event } of newestBackups(
    events,
    pubkey,
    (d) => d === NWC_BACKUP_D_TAG || isSparkBackupTag(d)
  )) {
    if (dTag === NWC_BACKUP_D_TAG) saved.nwc = event.created_at;
    else if (dTag === SPARK_BACKUP_D_TAG) saved.olderSpark = event.created_at;
    else saved.spark[dTag.slice(SPARK_BACKUP_D_TAG_PREFIX.length)] = event.created_at;
  }
  return saved;
}
