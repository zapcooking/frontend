/**
 * Live food photos for the brand page collage — the same recipe the mobile
 * apps' start screen uses (zapcooking_ios `FoodPhotoCache`, Android
 * `SplashViewModel`): recent #foodstr notes plus recipe covers, harvested
 * straight from a few relays, deduplicated and capped per author so one
 * prolific cook can't fill the grid.
 */

export type NostrEvent = {
  pubkey?: string;
  content?: string;
  tags?: unknown[][];
};

type Candidate = { url: string; pubkey: string };

const FOODSTR_RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.net'];
/** Recipes (kind 30023) always carry a cover photo — reliable food imagery. */
const RECIPE_RELAYS = ['wss://relay.primal.net', 'wss://nos.lol', 'wss://eden.nostr.land'];

const FOODSTR_FILTER = { kinds: [1], '#t': ['foodstr'], limit: 300 };
const RECIPE_FILTER = { kinds: [30023], '#t': ['zapcooking', 'nostrcooking'], limit: 150 };

const ROUND_TIMEOUT_MS = 3000;
const EOSE_GRACE_MS = 500;
export const MAX_PER_AUTHOR = 3;
export const TARGET_PHOTOS = 80;

const IMAGE_URL = /https?:\/\/\S+\.(?:jpe?g|png|webp)(?:[?#]\S*)?/gi;
const IS_IMAGE_URL = /^https?:\/\/\S+\.(?:jpe?g|png|webp)(?:[?#]\S*)?$/i;

/** Image URLs from an event's imeta/image tags and its content. */
export function extractImageUrls(event: NostrEvent): string[] {
  const urls: string[] = [];
  for (const tag of event.tags ?? []) {
    if (!Array.isArray(tag) || (tag[0] !== 'imeta' && tag[0] !== 'image')) continue;
    for (const v of tag.slice(1)) {
      if (typeof v !== 'string') continue;
      const cleaned = v.startsWith('url ') ? v.slice(4) : v;
      if (IS_IMAGE_URL.test(cleaned)) {
        urls.push(cleaned);
        break;
      }
    }
  }
  for (const m of (event.content ?? '').matchAll(IMAGE_URL)) urls.push(m[0]);
  return urls;
}

/** Dedupe by URL and cap each author, keeping first-seen order. */
export function pickPhotos(
  candidates: Candidate[],
  maxPerAuthor = MAX_PER_AUTHOR,
  target = TARGET_PHOTOS
): string[] {
  const seen = new Set<string>();
  const perAuthor = new Map<string, number>();
  const picked: string[] = [];
  for (const c of candidates) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    const n = perAuthor.get(c.pubkey) ?? 0;
    if (n >= maxPerAuthor) continue;
    perAuthor.set(c.pubkey, n + 1);
    picked.push(c.url);
    if (picked.length >= target) break;
  }
  return picked;
}

/** One relay, one REQ, harvest until EOSE (plus a short grace) or the deadline. */
function collect(relay: string, filter: object): Promise<Candidate[]> {
  return new Promise((resolve) => {
    const out: Candidate[] = [];
    let ws: WebSocket;
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
      resolve(out);
    };
    const deadline = setTimeout(finish, ROUND_TIMEOUT_MS);
    try {
      ws = new WebSocket(relay);
    } catch {
      finish();
      return;
    }
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'brand_food', filter]));
    ws.onmessage = (msg) => {
      let data: unknown;
      try {
        data = JSON.parse(String(msg.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      if (data[0] === 'EVENT' && data[2] && typeof data[2] === 'object') {
        const event = data[2] as NostrEvent;
        for (const url of extractImageUrls(event)) out.push({ url, pubkey: event.pubkey ?? '' });
      } else if (data[0] === 'EOSE' && !grace) {
        grace = setTimeout(finish, EOSE_GRACE_MS);
      }
    };
    ws.onerror = finish;
    ws.onclose = finish;
  });
}

/** Shuffle so every visit shows a different slice of the community. */
function shuffle<T>(items: T[]): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Fetch fresh photo URLs from all relays concurrently. Empty if every relay fails. */
export async function fetchFoodPhotos(): Promise<string[]> {
  const jobs = [
    ...FOODSTR_RELAYS.map((r) => collect(r, FOODSTR_FILTER)),
    ...RECIPE_RELAYS.map((r) => collect(r, RECIPE_FILTER))
  ];
  const batches = await Promise.all(jobs);
  return shuffle(pickPhotos(batches.flat()));
}

/**
 * The deck behind a grid of tiles: which photo each slot shows, and which
 * photo goes in next. Slots never show the same photo twice at once (as long
 * as the pool is bigger than the grid), and new photos come from a cursor
 * that walks the pool so every photo gets its turn.
 */
export type Deck = { slots: string[]; cursor: number };

/** Fill `size` slots from the pool, starting at `offset` so two grids differ. */
export function dealDeck(pool: string[], size: number, offset = 0): Deck {
  if (!pool.length) return { slots: Array(size).fill(''), cursor: 0 };
  const slots = Array.from({ length: size }, (_, i) => pool[(offset + i) % pool.length]);
  return { slots, cursor: (offset + size) % pool.length };
}

/**
 * Swap one slot for the next photo that isn't already on screen. `pick` chooses
 * the slot (random in the browser, fixed in tests). Returns the deck unchanged
 * when the pool has nothing new to offer.
 */
export function swapOne(deck: Deck, pool: string[], pick: (n: number) => number): Deck {
  if (pool.length <= 1 || !deck.slots.length) return deck;
  const showing = new Set(deck.slots);
  let cursor = deck.cursor % pool.length;
  for (let tries = 0; tries < pool.length; tries++) {
    const url = pool[cursor];
    cursor = (cursor + 1) % pool.length;
    if (showing.has(url) && pool.length > deck.slots.length) continue;
    const slot = pick(deck.slots.length);
    if (deck.slots[slot] === url) continue;
    const slots = deck.slots.slice();
    slots[slot] = url;
    return { slots, cursor };
  }
  return deck;
}

const CACHE_KEY = 'zc_brand_food_photos_v1';

/** The last live set, used when no relay answers. */
export function readCachedPhotos(storage: Pick<Storage, 'getItem'> | undefined): string[] {
  try {
    const raw = storage?.getItem(CACHE_KEY);
    const urls = raw ? JSON.parse(raw) : [];
    return Array.isArray(urls) ? urls.filter((u) => typeof u === 'string') : [];
  } catch {
    return [];
  }
}

export function writeCachedPhotos(storage: Pick<Storage, 'setItem'> | undefined, urls: string[]) {
  try {
    storage?.setItem(CACHE_KEY, JSON.stringify(urls));
  } catch {
    /* storage full or blocked: the cache is a nicety */
  }
}

/**
 * One step of a cascade toward `target` (a deal with no repeats): slot `i`
 * takes its target photo, and any other slot already showing that photo
 * (left over from the previous set) jumps to its own target too, repeating
 * until no photo shows twice. Every changed slot ends on its target, so the
 * chain stops, and the last step leaves exactly `target`.
 */
export function cascadeStep(slots: string[], target: string[], i: number): string[] {
  const next = slots.slice();
  const queue = [i];
  while (queue.length) {
    const k = queue.shift()!;
    if (next[k] === target[k]) continue;
    next[k] = target[k];
    next.forEach((u, j) => {
      if (j !== k && u === target[k] && next[j] !== target[j]) queue.push(j);
    });
  }
  return next;
}
