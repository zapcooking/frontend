/**
 * Our own relay's copy of a recipe, for the recipes public relays don't have.
 *
 * About one in five recipes on feed.zap.cooking isn't on any relay the app
 * reads by default, so opening its link said "Recipe not found". Articles have
 * the same gap and use this too.
 *
 * - Read over its own socket, never through NDK's pool: a relay added there
 *   stays for 30 seconds and receives whatever is published meanwhile.
 * - The public copy never waits for ours. With `onNewer`, a newer copy follows
 *   once it's been checked.
 * - Our relay can still hold a recipe its author deleted, so ours is only used
 *   after asking the public relays, and the author's own, for a deletion. If
 *   none of the public ones answer, ours isn't used.
 */
import { nip19, verifyEvent } from 'nostr-tools';
import { standardRelays } from '$lib/consts';
import { isPublicRelayUrl } from '$lib/live/endedEvent';
import {
  collect,
  type CollectOptions,
  type CollectResult,
  type Filter,
  type NostrEvent
} from '$lib/relayCollect';

export const OWN_RELAY = 'wss://feed.zap.cooking';
/** Keeps nearly everyone's relay list (kind 10002). */
const RELAY_LISTS = 'wss://purplepag.es';

export const OWN_COPY_TIMEOUT_MS = 4000;
export const DELETION_TIMEOUT_MS = 2000;
/** How long a public copy has before ours stops waiting for it. */
export const HEAD_START_MS = 1000;
const MAX_PUBLIC = 8;
const MAX_AUTHOR = 4;

export interface RecipeAddress {
  kind: number;
  pubkey: string;
  identifier: string;
}

type Ask = (
  url: string,
  subs: Record<string, Filter>,
  opts: CollectOptions
) => Promise<CollectResult>;

export interface OwnCopyOptions<T> {
  wrap: (event: NostrEvent) => T;
  /**
   * Called later if a newer version than the one returned turns up.
   * Leave it out where the recipe can't change once shown (a form being filled
   * in): then ours is used only if it has arrived by the time the public one has.
   */
  onNewer?: (event: T) => void;
  /** False for a recipe we block. Hidden recipes are the caller's check, before asking any relay. */
  allow?: (event: NostrEvent) => boolean | Promise<boolean>;
  /** Public relays to ask about a deletion, besides the app's own list. */
  relays?: string[];
  ask?: Ask;
}

const tagOf = (e: NostrEvent, name: string) => e.tags.find((t) => t[0] === name)?.[1];
const keyOf = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');

/** An author's "deleted" replacement: newer than the recipe, and empty. */
export const isTombstone = (e: Pick<NostrEvent, 'tags' | 'content'>) => e.tags.some((t) => t[0] === 'deleted') || !e.content.trim();

function unique(urls: string[]): string[] {
  const seen = new Set<string>();
  return urls.filter((u) => {
    const key = keyOf(u);
    if (!isPublicRelayUrl(u) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The newest genuine version of this recipe among `events`. */
function newest(events: NostrEvent[], address: RecipeAddress): NostrEvent | null {
  return (
    events
      .filter(
        (e) =>
          e.kind === address.kind &&
          e.pubkey === address.pubkey &&
          tagOf(e, 'd') === address.identifier
      )
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
      .find((e) => verifyEvent(e)) ?? null
  );
}

const versions = (a: RecipeAddress): Filter => ({
  kinds: [a.kind],
  authors: [a.pubkey],
  '#d': [a.identifier]
});

/**
 * What to show for our relay's `copy`: that copy, a newer version found while
 * checking, or null if the author deleted it or no public relay could say.
 */
async function checked(
  copy: NostrEvent,
  address: RecipeAddress,
  relays: string[],
  ask: Ask
): Promise<NostrEvent | null> {
  if (isTombstone(copy)) return copy;
  const coordinate = `${address.kind}:${address.pubkey}:${address.identifier}`;
  const subs = {
    versions: versions(address),
    byAddress: { kinds: [5], authors: [address.pubkey], '#a': [coordinate] },
    byId: { kinds: [5], authors: [address.pubkey], '#e': [copy.id] }
  };
  const endsAt = Date.now() + DELETION_TIMEOUT_MS;
  const askAll = (urls: string[]) =>
    Promise.all(urls.map((url) => ask(url, subs, { timeoutMs: Math.max(0, endsAt - Date.now()) })));
  const publicRelays = unique([...standardRelays, ...relays])
    .filter((u) => keyOf(u) !== OWN_RELAY)
    .slice(0, MAX_PUBLIC);

  const authorRelays = async () => {
    const { events } = await ask(
      RELAY_LISTS,
      { list: { kinds: [10002], authors: [address.pubkey], limit: 1 } },
      { timeoutMs: DELETION_TIMEOUT_MS / 2 }
    );
    const list = events.list
      .filter((e) => e.kind === 10002 && e.pubkey === address.pubkey)
      .sort((a, b) => b.created_at - a.created_at)[0];
    const asked = new Set([OWN_RELAY, ...publicRelays].map(keyOf));
    const writes = (list?.tags ?? [])
      .filter((t) => t[0] === 'r' && t[1] && t[2] !== 'read')
      .map((t) => t[1]);
    return askAll(
      unique(writes)
        .filter((u) => !asked.has(keyOf(u)))
        .slice(0, MAX_AUTHOR)
    );
  };

  const [theirs, ours, authors] = await Promise.all([
    askAll(publicRelays),
    askAll([OWN_RELAY]),
    authorRelays()
  ]);
  const answered = theirs.some(
    (r) => Object.keys(subs).every((k) => r.done[k]) && !Object.keys(r.closed).length
  );
  if (!answered) return null;

  const answers = [...theirs, ...ours, ...authors];
  const all = (key: keyof typeof subs) => answers.flatMap((r) => r.events[key] ?? []);
  const latest = newest([copy, ...all('versions')], address) ?? copy;
  if (isTombstone(latest)) return latest;
  const deleted = [...all('byAddress'), ...all('byId')].some(
    (e) =>
      e.kind === 5 &&
      e.pubkey === address.pubkey &&
      e.tags.some(
        (t) =>
          (t[0] === 'a' && t[1] === coordinate && e.created_at >= latest.created_at) ||
          (t[0] === 'e' && t[1] === latest.id)
      ) &&
      verifyEvent(e)
  );
  return deleted ? null : latest;
}

/**
 * The recipe from the public relays (`publicCopy`, the fetch the page already
 * makes) or from ours, whichever is newer. Rejects only as `publicCopy` did.
 */
export async function withOwnRelayCopy<T extends { created_at?: number }>(
  publicCopy: Promise<T | null>,
  address: RecipeAddress,
  opts: OwnCopyOptions<T>
): Promise<T | null> {
  const ask = opts.ask ?? collect;
  let arrived: NostrEvent | null = null;
  const own = ask(OWN_RELAY, { versions: versions(address) }, { timeoutMs: OWN_COPY_TIMEOUT_MS })
    .then((r) => (arrived = newest(r.events.versions, address)))
    .catch(() => null);

  const use = async (copy: NostrEvent | null, than: T | null): Promise<T | null> => {
    const isNewer = (e: NostrEvent) => !than || e.created_at > (than.created_at ?? 0);
    if (!copy || !isNewer(copy)) return null;
    try {
      const event = await checked(copy, address, opts.relays ?? [], ask);
      if (!event || !(await (opts.allow?.(event) ?? true))) return null;
      return opts.wrap(event);
    } catch {
      return null;
    }
  };

  const settled = publicCopy.then(
    (event) => ({ event, error: undefined as unknown }),
    (error) => ({ event: null, error: error ?? new Error('Failed to load recipe') })
  );
  // A public relay that never answers can hold `publicCopy` for 10 seconds. The
  // check asks the same relays for itself, so it doesn't have to wait that long.
  const ours = own.then(async (copy) => {
    if (!copy) return null;
    const slow = new Promise<undefined>((resolve) => setTimeout(resolve, HEAD_START_MS));
    const first = await Promise.race([settled, slow]);
    return first?.event ? null : use(copy, null);
  });

  const first = await Promise.race([
    settled,
    ours.then((event) => (event ? { ours: event } : new Promise<never>(() => {})))
  ]);
  if ('ours' in first) {
    void settled.then(({ event }) => {
      if (event && (event.created_at ?? 0) > (first.ours.created_at ?? 0)) opts.onNewer?.(event);
    });
    return first.ours;
  }

  const found = first.event;
  if (found) {
    if (!opts.onNewer) return (await use(arrived, found)) ?? found;
    void own.then((copy) => use(copy, found)).then((event) => event && opts.onNewer?.(event));
    return found;
  }
  const event = await ours;
  if (!event && first.error) throw first.error;
  return event;
}

/** The event id in a `note1…`, `nevent1…` or hex link. */
function eventIdOf(link: string): string | null {
  if (/^[0-9a-f]{64}$/i.test(link)) return link.toLowerCase();
  try {
    const decoded = nip19.decode(link);
    if (decoded.type === 'note') return decoded.data;
    return decoded.type === 'nevent' ? decoded.data.id : null;
  } catch {
    return null;
  }
}

/** The address of a recipe linked by event id, if our relay has that event. Never rejects. */
export async function ownRelayAddressOf(
  link: string,
  kinds: number[],
  ask: Ask = collect
): Promise<RecipeAddress | null> {
  const id = eventIdOf(link);
  if (!id) return null;
  try {
    const { events } = await ask(
      OWN_RELAY,
      { byId: { ids: [id], kinds } },
      { timeoutMs: OWN_COPY_TIMEOUT_MS }
    );
    const event = events.byId.find((e) => e.id === id && kinds.includes(e.kind) && verifyEvent(e));
    const identifier = event && tagOf(event, 'd');
    return event && identifier ? { kind: event.kind, pubkey: event.pubkey, identifier } : null;
  } catch {
    return null;
  }
}
