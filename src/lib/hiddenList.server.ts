/**
 * Where the "hide everywhere" list ($lib/hiddenList) is kept: GATED_CONTENT, one
 * key per entry, so two admins saving at once can't undo each other.
 *
 *   hidden_everywhere:<type>:<hash>  → HiddenItem, with a summary in the key's metadata
 *
 * An undone entry stays, marked, as the record of who did what and when.
 * Reads throw when KV fails. A caller must never take that for an empty list.
 */
import { dev } from '$app/environment';
import { ADMIN_PUBKEYS } from './adminAuth';
import { setHiddenList } from './blockedAccounts';
import {
  hashOf,
  isHiddenTarget,
  type HiddenHashes,
  type HiddenItem,
  type HiddenTarget,
  type HiddenType
} from './hiddenList';
import { devStore, type ReadsModerationKV } from './reads/moderation.server';

const PREFIX = 'hidden_everywhere:';
const KEY = /^hidden_everywhere:(account|post|address):([0-9a-f]{64})$/;
/** KV refuses more than 1,024 bytes. */
const MAX_METADATA_BYTES = 1000;

type Store = NonNullable<ReadsModerationKV>;
/** `item` is left out when the address is too long to fit. */
type Metadata = { undone?: boolean; item?: HiddenItem } | null | undefined;

const keyOf = ({ type, value }: HiddenTarget) => `${PREFIX}${type}:${hashOf(value)}`;

function storeOf(kv: ReadsModerationKV): Store {
  if (kv) return kv;
  if (dev) return devStore;
  throw new Error('GATED_CONTENT is not bound');
}

async function entries(store: Store) {
  const found: { name: string; type: HiddenType; hash: string; metadata: Metadata }[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list!({ prefix: PREFIX, limit: 1000, cursor });
    for (const { name, metadata } of page.keys) {
      const [, type, hash] = KEY.exec(name) ?? [];
      if (hash)
        found.push({ name, type: type as HiddenType, hash, metadata: metadata as Metadata });
    }
    if (page.list_complete === false && !page.cursor) throw new Error('the list was cut short');
    cursor = page.list_complete === false ? page.cursor : undefined;
  } while (cursor);
  return found;
}

/** What is hidden now, as hashes. */
export async function readHiddenHashes(kv: ReadsModerationKV): Promise<HiddenHashes> {
  const hidden = (await entries(storeOf(kv))).filter((e) => !e.metadata?.undone);
  const of = (type: HiddenType) => hidden.filter((e) => e.type === type).map((e) => e.hash);
  // KV sorts by hash, so the order gives away nothing about when each was added.
  return { accounts: of('account'), posts: of('post'), addresses: of('address') };
}

async function readItem(store: Store, key: string): Promise<HiddenItem | null> {
  const raw = (await store.get(key, 'text')) as string | null;
  return raw ? (JSON.parse(raw) as HiddenItem) : null;
}

/** For the review page: what is hidden and what was undone, the newest first. */
export async function readHiddenItems(kv: ReadsModerationKV): Promise<HiddenItem[]> {
  const store = storeOf(kv);
  const items = await Promise.all(
    (await entries(store)).map(async (e) => e.metadata?.item ?? (await readItem(store, e.name)))
  );
  const changed = (item: HiddenItem) => item.undone?.at ?? item.at;
  return items
    .filter((item): item is HiddenItem => !!item)
    .sort((a, b) => changed(b).localeCompare(changed(a)));
}

async function write(store: Store, item: HiddenItem): Promise<HiddenItem> {
  const undone = !!item.undone;
  const full = { undone, item };
  const fits = new TextEncoder().encode(JSON.stringify(full)).length <= MAX_METADATA_BYTES;
  await store.put(keyOf(item), JSON.stringify(item), { metadata: fits ? full : { undone } });
  // The next request here reads it again.
  freshUntil = 0;
  return item;
}

export type HideResult = { item: HiddenItem } | { error: 'invalid_target' | 'is_admin' };

export async function hideEverywhere(
  kv: ReadsModerationKV,
  target: { type: unknown; value: unknown },
  by: string
): Promise<HideResult> {
  if (!isHiddenTarget(target.type, target.value)) return { error: 'invalid_target' };
  const { type, value } = target as HiddenTarget;
  if (type === 'account' && ADMIN_PUBKEYS.includes(value)) return { error: 'is_admin' };
  const store = storeOf(kv);
  const now = await readItem(store, keyOf({ type, value }));
  // Hidden already: keep who did it first. Saved again all the same, because KV can
  // answer with what was there a minute ago, before it was undone.
  if (now && !now.undone) return { item: await write(store, now) };
  return { item: await write(store, { type, value, by, at: new Date().toISOString() }) };
}

/** Null for anything that can't be on the list. */
export async function undoHide(
  kv: ReadsModerationKV,
  target: { type: unknown; value: unknown },
  by: string
): Promise<HiddenItem | null> {
  if (!isHiddenTarget(target.type, target.value)) return null;
  const store = storeOf(kv);
  const { type, value } = target as HiddenTarget;
  const now = await readItem(store, keyOf({ type, value }));
  // Undone already: saved again, for the same reason as above.
  if (now?.undone) return write(store, now);
  const at = new Date().toISOString();
  // Nothing there is an old answer too, for something hidden within the last minute.
  // Who hid it isn't known then, so the one undoing it stands in.
  return write(store, { ...(now ?? { type, value, by, at }), undone: { by, at } });
}

// --- The copy this server filters with ---------------------------------------

const FRESH_MS = 30_000;
const RETRY_MS = 5_000;
/** Older than this, a request waits for a new copy instead of using it. */
const STALE_MS = 5 * 60_000;
const MAX_WAIT_MS = 1000;

let freshUntil = 0;
let loadedAt = 0;

/** Tests only. */
export function __resetHiddenList(): void {
  freshUntil = 0;
  loadedAt = 0;
}

/**
 * Give the filter the current list before a page or a link preview is made.
 * Never throws and never holds a request for more than a second: when KV fails,
 * the last copy stays in use, and without one the page is shown.
 */
export async function ensureHiddenList(
  kv: ReadsModerationKV,
  waitUntil?: (work: Promise<unknown>) => void
): Promise<void> {
  const now = Date.now();
  if (now < freshUntil) return;
  freshUntil = now + RETRY_MS;
  // Each request reads for itself: Workers can't share one request's read with another.
  const read = (async () => {
    try {
      setHiddenList(await readHiddenHashes(kv));
      loadedAt = Date.now();
      freshUntil = loadedAt + FRESH_MS;
    } catch (err) {
      console.error('[hidden list] not loaded:', err);
    }
  })();
  waitUntil?.(read);
  if (now - loadedAt < STALE_MS) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([read, new Promise((done) => (timer = setTimeout(done, MAX_WAIT_MS)))]);
  clearTimeout(timer);
}
