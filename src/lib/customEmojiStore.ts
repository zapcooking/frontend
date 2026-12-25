/**
 * The signed-in person's custom emoji (NIP-30): their kind 10030 list and the kind 30030
 * sets it points to. Read when an emoji picker or the composer opens, not at sign-in,
 * and kept on the device so the next time they are there at once.
 */
import { get, readable, writable, type Readable } from 'svelte/store';
import { browser } from '$app/environment';
import { NDKRelaySet, NDKSubscriptionCacheUsage, type NDKEvent, type NDKFilter } from '@nostr-dev-kit/ndk';
import { ndk, userPublickey } from '$lib/nostr';
import { getOutboxRelays, getOutboxRelaysMany } from '$lib/relayListCache';
import {
  buildPacks, emojiTagsFor, setRefs, EMOJI_SET, USER_EMOJI_LIST,
  type CustomEmoji, type EmojiPack, type ListEvent
} from '$lib/customEmoji';

const KEY = 'zapcooking_custom_emoji:';
const FRESH_MS = 10 * 60 * 1000;
/** Asked again sooner when something was missing: not every relay may have answered. */
const RETRY_MS = 60 * 1000;
const QUERY_MS = 6000;
const MAX_SETS = 60;

const packs = writable<EmojiPack[]>([]);
export const emojiPacks: Readable<EmojiPack[]> = readable<EmojiPack[]>([], (set) => packs.subscribe(set));

let owner = '';
let loadedAt = 0;
let loading: Promise<void> | null = null;

/** The list and sets as last read. An answer adds to them; it never empties them. */
interface Kept {
  list: ListEvent | null;
  sets: ListEvent[];
}
let kept: Kept = { list: null, sets: [] };

function stored(pubkey: string): Kept {
  try {
    const { list, sets } = JSON.parse(localStorage.getItem(KEY + pubkey) || '{}');
    if (Array.isArray(list?.tags) && Array.isArray(sets)) return { list, sets };
  } catch {
    /* unreadable: read again */
  }
  return { list: null, sets: [] };
}

const USED = new Set(['d', 'title', 'name', 'a', 'emoji']);
const slim = (e: NDKEvent): ListEvent => ({
  pubkey: e.pubkey,
  created_at: e.created_at,
  tags: e.tags.filter((t) => USED.has(t[0]))
});
const addressOf = (s: ListEvent) => `${EMOJI_SET}:${s.pubkey}:${s.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;

const isRelay = (url: string) => {
  try {
    return new URL(url).protocol === 'wss:';
  } catch {
    return false; // a list can say anything
  }
};

if (browser) {
  userPublickey.subscribe((pubkey) => {
    if ((pubkey || '') === owner) return;
    owner = pubkey || '';
    loadedAt = 0;
    loading = null;
    kept = stored(owner);
    packs.set(buildPacks(kept.list, kept.sets));
  });
}

/** Null when no relay answered: not the same as having none. */
async function query(filter: NDKFilter, relays: string[]): Promise<NDKEvent[] | null> {
  const $ndk = get(ndk);
  const pool = [...$ndk.pool.relays.values()].map((r) => r.url);
  const urls = [...new Set([...relays, ...pool].map((u) => u.replace(/\/+$/, '')))].filter(isRelay);
  if (!urls.length) return null;
  return new Promise((resolve) => {
    const got: NDKEvent[] = [];
    const sub = $ndk.subscribe(
      filter,
      { closeOnEose: true, groupable: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
      NDKRelaySet.fromRelayUrls(urls, $ndk),
      false
    );
    const done = (events: NDKEvent[] | null) => {
      clearTimeout(timer);
      sub.stop();
      resolve(events);
    };
    const timer = setTimeout(() => done(got.length ? got : null), QUERY_MS);
    sub.on('event', (e: NDKEvent) => got.push(e));
    sub.on('eose', () => done(got));
    sub.start();
  });
}

async function load(pubkey: string): Promise<void> {
  const lists = await query({ kinds: [USER_EMOJI_LIST as number], authors: [pubkey] }, await getOutboxRelays(pubkey));
  if (!lists || owner !== pubkey) return;
  const list = [...(kept.list ? [kept.list] : []), ...lists.filter((e) => e.pubkey === pubkey).map(slim)].reduce<ListEvent | null>(
    (a, b) => (a && (a.created_at ?? 0) >= (b.created_at ?? 0) ? a : b),
    null
  );
  const refs = setRefs(list).slice(0, MAX_SETS);
  let found: ListEvent[] = [];
  if (refs.length) {
    const authors = [...new Set(refs.map((r) => r.pubkey))];
    const outbox = await getOutboxRelaysMany(authors).catch(() => new Map<string, string[]>());
    const relays = [...refs.flatMap((r) => r.relay ?? []), ...[...outbox.values()].flatMap((urls) => urls.slice(0, 2))];
    const ds = [...new Set(refs.map((r) => r.d))];
    found = ((await query({ kinds: [EMOJI_SET as number], authors, '#d': ds }, relays)) ?? []).map(slim);
    if (owner !== pubkey) return;
  }
  const newest = new Map<string, ListEvent>();
  for (const s of [...kept.sets, ...found]) {
    const address = addressOf(s);
    if (!refs.some((r) => r.address === address)) continue;
    if ((s.created_at ?? 0) >= (newest.get(address)?.created_at ?? 0)) newest.set(address, s);
  }
  kept = { list, sets: [...newest.values()] };
  packs.set(buildPacks(kept.list, kept.sets));
  const all = !!list && refs.every((r) => found.some((s) => addressOf(s) === r.address));
  loadedAt = Date.now() - (all ? 0 : FRESH_MS - RETRY_MS);
  if (!list) return;
  try {
    localStorage.setItem(KEY + pubkey, JSON.stringify(kept));
  } catch {
    /* storage full: read again next time */
  }
}

/** Bring them up to date, at most every ten minutes. Never throws. */
export function loadCustomEmoji(): Promise<void> {
  if (!browser || !owner || Date.now() - loadedAt < FRESH_MS) return Promise.resolve();
  if (!loading) {
    const mine: Promise<void> = load(owner)
      .catch(() => {})
      .finally(() => {
        if (loading === mine) loading = null;
      });
    loading = mine;
  }
  return loading;
}

export const allCustomEmoji = (): CustomEmoji[] => get(packs).flatMap((p) => p.emojis);

/** The tags for the signed-in person's emoji that a text uses. */
export const customEmojiTags = (text: string): string[][] => emojiTagsFor(text, allCustomEmoji());
