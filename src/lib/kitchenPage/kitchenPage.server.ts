/**
 * Reads a cook's page from relays. Relays can send anything, so every event used here is
 * the cook's own and has a checked signature.
 */
import { nip19 } from 'nostr-tools';
import { RECIPE_TAGS, isHiddenRecipeEvent, isTaggedRecipe, standardRelays } from '$lib/consts';
import { parseCoordinate } from '$lib/coordinate';
import { PACK_TAGS, packCard } from '$lib/landing/packs';
import { isBlockedReadsPointer } from '$lib/reads/moderation';
import type { ReadsModerationLists } from '$lib/reads/moderationConfig';
import { validateMarkdownTemplate } from '$lib/recipeValidator';
import { collect, type Filter, type NostrEvent } from '$lib/relayCollect';
import { deletedBy, newestVersions } from './genuine';
import {
  ENOUGH_RELAYS,
  MAX_COLLECTIONS,
  MAX_FEATURED,
  PACK_KIND,
  PAGE_SETTINGS_D,
  PAGE_SETTINGS_KIND,
  RECIPES_AT_A_TIME,
  RECIPE_KIND,
  kitchenRecipe,
  linkTo,
  newestFirst,
  readPageSettings,
  tagValue,
  type KitchenPack,
  type KitchenPage,
  type KitchenRecipe
} from './kitchenPage';

/**
 * These refuse events from people who aren't their paying members, so not having something
 * says nothing about whether it exists. What they send is used, but they aren't counted.
 */
const NOT_COUNTED = ['wss://nostr.wine'];
/** After that, how long the slower ones have to add something. */
const GRACE_MS = 300;
const FIRST_TIMEOUT_MS = 3000;
const SECOND_TIMEOUT_MS = 2000;
const ALL_TIMEOUT_MS = 10_000;
/** Enough to fill the first screen after edits, old versions and hidden ones drop out. */
const FIRST_RECIPES = 60;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
/** No relay we read caps an answer at fewer than this, so a shorter one is all it has. */
const SMALLEST_LIMIT = 100;
/** How long an answer is reused. Answers with something missing aren't. */
const KEEP_MS = 60_000;
/** Someone who has just turned their page on shouldn't be told there isn't one. */
const KEEP_NONE_MS = 5_000;
/** What a cook looking at their own change will accept. */
const FRESH_MS = 2_000;
const MAX_KEPT = 50;

export type Loaded =
  | { state: 'page'; page: Omit<KitchenPage, 'name' | 'blog'> }
  | { state: 'none' }
  | { state: 'unknown' };
export interface AllRecipes {
  recipes: KitchenRecipe[];
  complete: boolean;
}

const kept = new Map<string, { value: unknown; at: number; until: number }>();

/**
 * Only answers with nothing missing are reused. Readers never share a read that's still
 * going: on Cloudflare it stops when the reader who started it leaves, and the others
 * would wait for nothing.
 */
async function reuse<T>(
  key: string,
  load: () => Promise<{ value: T; whole: boolean; keepMs?: number }>,
  maxAgeMs = KEEP_MS
): Promise<T> {
  const known = remembered<T>(key, maxAgeMs);
  if (known) return known;
  const { value, whole, keepMs = KEEP_MS } = await load();
  if (whole) {
    kept.delete(key);
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value as string);
    const at = Date.now();
    kept.set(key, { value, at, until: at + keepMs });
  }
  return value;
}

function remembered<T>(key: string, maxAgeMs = KEEP_MS): T | undefined {
  const hit = kept.get(key);
  return hit && Date.now() < Math.min(hit.until, hit.at + maxAgeMs) ? (hit.value as T) : undefined;
}

export function resetKitchenPagesForTests(): void {
  kept.clear();
}

interface RelayRead {
  events: Record<string, NostrEvent[]>;
  /** The relay answered everything it was asked. */
  answered: boolean;
}

/** Read every relay, and stop soon after enough of them have answered. */
async function readRelays(
  read: (url: string, signal: AbortSignal) => Promise<RelayRead>
): Promise<{ events: Record<string, NostrEvent[]>; enough: boolean }> {
  const stop = new AbortController();
  let answered = 0;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const reads = await Promise.all(
    standardRelays.map(async (url) => {
      const result = await read(url, stop.signal);
      if (result.answered && !NOT_COUNTED.includes(url) && ++answered === ENOUGH_RELAYS)
        grace = setTimeout(() => stop.abort(), GRACE_MS);
      return result;
    })
  );
  clearTimeout(grace);
  const events: Record<string, NostrEvent[]> = {};
  const seen = new Set<string>();
  for (const r of reads) {
    for (const [key, list] of Object.entries(r.events)) {
      events[key] ??= [];
      for (const e of list) {
        // The signature is part of this, so a bad copy can't stand in for a good one.
        const id = `${key} ${e.id} ${e.sig}`;
        if (!seen.has(id)) events[key].push(e);
        seen.add(id);
      }
    }
  }
  return { events, enough: answered >= ENOUGH_RELAYS };
}

const ask = (subs: Record<string, Filter>, timeoutMs: number) =>
  readRelays(async (url, signal) => {
    const { events, done, closed } = await collect(url, subs, { timeoutMs, signal });
    return { events, answered: Object.keys(subs).every((k) => done[k] && !(k in closed)) };
  });

interface ReadDeps {
  pubkey: string;
  /** The admin's blocked recipes and accounts. */
  moderation: ReadsModerationLists;
}

/** Recipes a reader may see, newest first. */
function visibleRecipes(
  { pubkey, moderation }: ReadDeps,
  events: NostrEvent[] | undefined,
  deletions: NostrEvent[] | undefined
): KitchenRecipe[] {
  const deleted = deletedBy(deletions, pubkey);
  return newestVersions(events, RECIPE_KIND, pubkey)
    .filter(
      (e) =>
        isTaggedRecipe(e) &&
        !e.tags.some((t) => t[0] === 'deleted') &&
        !deleted(e) &&
        !isHiddenRecipeEvent(e) &&
        typeof validateMarkdownTemplate(e.content) !== 'string'
    )
    .flatMap((e) => {
      const recipe = kitchenRecipe(e);
      return recipe ? [{ recipe, e }] : [];
    })
    .filter(
      ({ recipe, e }) =>
        !isBlockedReadsPointer(
          { pubkey, eventId: e.id, naddr: recipe.href.split('/')[2], identifier: tagValue(e, 'd') },
          moderation
        )
    )
    .map(({ recipe }) => recipe)
    .sort(newestFirst);
}

/** Recipe Packs a reader may see, by address. */
function visiblePacks(
  pubkey: string,
  events: NostrEvent[] | undefined,
  deletions: NostrEvent[] | undefined
): Map<string, KitchenPack> {
  const deleted = deletedBy(deletions, pubkey);
  return new Map(
    newestVersions(events, PACK_KIND, pubkey)
      .filter(
        (e) =>
          !deleted(e) &&
          !e.tags.some((t) => t[0] === 'deleted') &&
          linkTo(PACK_KIND, pubkey, tagValue(e, 'd')) !== null
      )
      .flatMap((e) => packCard(e) ?? [])
      .map(({ coordinate, href, title, image, recipeCount }) => [
        coordinate,
        { coordinate, href, title, image, recipeCount }
      ])
  );
}

const recipeFilter = (pubkey: string, limit: number): Filter => ({
  kinds: [RECIPE_KIND],
  authors: [pubkey],
  '#t': RECIPE_TAGS,
  limit
});
const deletionFilter = (pubkey: string): Filter => ({ kinds: [5], authors: [pubkey], limit: 500 });

const withoutText = ({ content: _content, ...rest }: KitchenRecipe): KitchenRecipe => rest;

const webAddress = (value: unknown) =>
  typeof value === 'string' && /^https:\/\/\S+$/.test(value.trim()) ? value.trim() : '';

function profileOf(events: NostrEvent[] | undefined, pubkey: string) {
  let p: Record<string, unknown> = {};
  try {
    p = JSON.parse(newestVersions(events, 0, pubkey)[0]?.content ?? '{}') ?? {};
  } catch {
    // A profile that can't be read is an empty one.
  }
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return {
    displayName: (text(p.display_name) || text(p.displayName) || text(p.name)).slice(0, 100),
    about: text(p.about).slice(0, 2000),
    picture: webAddress(p.picture),
    banner: webAddress(p.banner)
  };
}

/** The top of the page and the first recipes. It never waits for a long recipe list. */
export function loadKitchenPage(
  deps: ReadDeps,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<Loaded> {
  const { pubkey } = deps;
  const load = async (): Promise<{ value: Loaded; whole: boolean; keepMs?: number }> => {
    const { events, enough } = await ask(
      {
        settings: {
          kinds: [PAGE_SETTINGS_KIND],
          authors: [pubkey],
          '#d': [PAGE_SETTINGS_D],
          limit: 5
        },
        profile: { kinds: [0], authors: [pubkey], limit: 5 },
        recipes: recipeFilter(pubkey, FIRST_RECIPES),
        deletions: deletionFilter(pubkey)
      },
      FIRST_TIMEOUT_MS
    );
    const record = newestVersions(events.settings, PAGE_SETTINGS_KIND, pubkey).find(
      (e) => tagValue(e, 'd') === PAGE_SETTINGS_D
    );
    if (!record)
      return {
        value: { state: enough ? 'none' : 'unknown' },
        whole: enough,
        keepMs: KEEP_NONE_MS
      };
    const settings = readPageSettings(record);
    const deleted = deletedBy(events.deletions, pubkey);
    if (!settings?.on || deleted(record))
      return { value: { state: 'none' }, whole: enough, keepMs: KEEP_NONE_MS };

    const newest = visibleRecipes(deps, events.recipes, events.deletions);
    const missing = settings.featured.filter((a) => !newest.some((r) => r.coordinate === a));
    const names = (list: string[]) => list.flatMap((a) => parseCoordinate(a)?.identifier ?? []);
    const subs: Record<string, Filter> = {};
    if (missing.length)
      subs.featured = { ...recipeFilter(pubkey, MAX_FEATURED * 3), '#d': names(missing) };
    if (settings.collections.length)
      subs.packs = {
        kinds: [PACK_KIND],
        authors: [pubkey],
        '#d': names(settings.collections),
        limit: MAX_COLLECTIONS * 3
      };
    const more = Object.keys(subs).length
      ? await ask(subs, SECOND_TIMEOUT_MS)
      : { events: {} as Record<string, NostrEvent[]>, enough: true };

    const byAddress = new Map(
      [...newest, ...visibleRecipes(deps, more.events.featured, events.deletions)].map((r) => [
        r.coordinate,
        r
      ])
    );
    const packs = visiblePacks(pubkey, more.events.packs, events.deletions);
    // The whole list, when someone has just loaded it, has the right order.
    const all = remembered<AllRecipes>(`all:${pubkey}`)?.recipes;
    // Fewer than asked for means a relay had no more to send.
    const everything = !!all || (enough && (events.recipes?.length ?? 0) < FIRST_RECIPES);
    const list = all ?? newest;
    const complete = everything && more.enough && list.length <= RECIPES_AT_A_TIME;
    const first = list.slice(0, RECIPES_AT_A_TIME);
    const value: Loaded = {
      state: 'page',
      page: {
        pubkey,
        ...profileOf(events.profile, pubkey),
        // With their text, so a reader's muted words work here too.
        featured: settings.featured.flatMap((a) => byAddress.get(a) ?? []),
        collections: settings.collections.flatMap((a) => packs.get(a) ?? []),
        // As saved. Whether the blog is still connected is checked for every reader.
        links: settings.links,
        more: settings.more,
        // The full list brings the text. When this already is the full list, nothing else will.
        recipes: complete ? first : first.map(withoutText),
        complete
      }
    };
    return { value, whole: enough && more.enough };
  };
  return reuse(`page:${pubkey}`, load, fresh ? FRESH_MS : KEEP_MS);
}

/** Every recipe of this cook's, a page at a time from each relay. */
export function loadAllRecipes(deps: ReadDeps): Promise<AllRecipes> {
  const { pubkey } = deps;
  return reuse(`all:${pubkey}`, async () => {
    const deadline = Date.now() + ALL_TIMEOUT_MS;
    const { events, enough } = await readRelays(async (url, signal) => {
      const got = new Map<string, NostrEvent>();
      const deletions: NostrEvent[] = [];
      const result = (answered: boolean) => ({
        events: { recipes: [...got.values()], deletions },
        answered
      });
      let until: number | undefined;
      /** Too many recipes share a moment to ask for the rest of them. */
      let skipped = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const subs: Record<string, Filter> = {
          recipes: { ...recipeFilter(pubkey, PAGE_SIZE), ...(until ? { until } : {}) }
        };
        if (page === 0) subs.deletions = deletionFilter(pubkey);
        const r = await collect(url, subs, { timeoutMs: deadline - Date.now(), signal });
        deletions.push(...(r.events.deletions ?? []));
        const fresh = r.events.recipes.filter((e) => !got.has(e.id));
        for (const e of fresh) got.set(e.id, e);
        if (!r.done.recipes || r.closed.recipes !== undefined) return result(false);
        // Relays cap how much they send at once, so only an answer with nothing new is the end.
        const sent = r.events.recipes;
        if (!fresh.length) {
          // Unless all it can send at once are from the same moment: there may be more of
          // those, and older ones too. Carry on before that moment, and don't claim it's all.
          const at = sent[0]?.created_at;
          if (sent.length < SMALLEST_LIMIT || sent.some((e) => e.created_at !== at))
            return result(!skipped);
          skipped = true;
          until = at - 1;
          continue;
        }
        until = Math.min(...fresh.map((e) => e.created_at));
      }
      return result(false);
    });
    const recipes = visibleRecipes(deps, events.recipes, events.deletions);
    return { value: { recipes, complete: enough }, whole: enough };
  });
}

/** Every Recipe Pack of this cook's that their page could show, newest first. */
export async function loadAllPacks({
  pubkey
}: ReadDeps): Promise<{ packs: KitchenPack[]; complete: boolean }> {
  const { events, enough } = await ask(
    {
      packs: { kinds: [PACK_KIND], authors: [pubkey], '#t': PACK_TAGS, limit: PAGE_SIZE },
      deletions: deletionFilter(pubkey)
    },
    FIRST_TIMEOUT_MS
  );
  return {
    packs: [...visiblePacks(pubkey, events.packs, events.deletions).values()],
    complete: enough
  };
}

export const profilePath = (pubkey: string) => `/user/${nip19.npubEncode(pubkey)}`;
