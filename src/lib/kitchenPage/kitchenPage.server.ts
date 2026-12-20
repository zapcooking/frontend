/**
 * Reads a cook's page from relays. Relays can send anything, so every event used here is
 * the cook's own and has a checked signature.
 */
import { nip19 } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { RECIPE_TAGS, isHiddenRecipeEvent, isTaggedRecipe, standardRelays } from '$lib/consts';
import { parseCoordinate } from '$lib/coordinate';
import { packCard } from '$lib/landing/packs';
import { isBlockedReadsPointer } from '$lib/reads/moderation';
import type { ReadsModerationLists } from '$lib/reads/moderationConfig';
import { validateMarkdownTemplate } from '$lib/recipeValidator';
import { collect, type Filter, type NostrEvent } from '$lib/relayCollect';
import {
  MAX_COLLECTIONS,
  MAX_FEATURED,
  PACK_KIND,
  PAGE_SETTINGS_D,
  PAGE_SETTINGS_KIND,
  RECIPES_AT_A_TIME,
  RECIPE_KIND,
  kitchenRecipe,
  newestFirst,
  readPageSettings,
  tagValue,
  type KitchenPage,
  type KitchenRecipe
} from './kitchenPage';

/** This many relays must answer before we believe something isn't there. */
const ENOUGH = 2;
/** After that, how long the slower ones have to add something. */
const GRACE_MS = 300;
const FIRST_TIMEOUT_MS = 3000;
const SECOND_TIMEOUT_MS = 2000;
const ALL_TIMEOUT_MS = 10_000;
/** Enough to fill the first screen after edits, old versions and hidden ones drop out. */
const FIRST_RECIPES = 60;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
/** How long an answer is reused. Answers with something missing aren't. */
const KEEP_MS = 60_000;
const MAX_KEPT = 50;

export type Loaded =
  { state: 'page'; page: Omit<KitchenPage, 'name'> } | { state: 'none' } | { state: 'unknown' };
export interface AllRecipes {
  recipes: KitchenRecipe[];
  complete: boolean;
}

const kept = new Map<string, { value: unknown; until: number }>();
const asking = new Map<string, Promise<unknown>>();

/** One read per cook at a time, and only answers with nothing missing are reused. */
async function reuse<T>(
  key: string,
  load: () => Promise<{ value: T; whole: boolean }>
): Promise<T> {
  const known = remembered<T>(key);
  if (known) return known;
  let pending = asking.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = load()
      .then(({ value, whole }) => {
        if (!whole) return value;
        kept.delete(key);
        if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value as string);
        kept.set(key, { value, until: Date.now() + KEEP_MS });
        return value;
      })
      .finally(() => asking.delete(key));
    asking.set(key, pending);
  }
  return pending;
}

function remembered<T>(key: string): T | undefined {
  const hit = kept.get(key);
  return hit && Date.now() < hit.until ? (hit.value as T) : undefined;
}

export function resetKitchenPagesForTests(): void {
  kept.clear();
  asking.clear();
}

interface RelayRead {
  events: Record<string, NostrEvent[]>;
  /** The relay answered everything. */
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
      if (result.answered && ++answered === ENOUGH)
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
  return { events, enough: answered >= ENOUGH };
}

const ask = (subs: Record<string, Filter>, timeoutMs: number) =>
  readRelays(async (url, signal) => {
    const { events, done, closed } = await collect(url, subs, { timeoutMs, signal });
    return { events, answered: Object.keys(subs).every((k) => done[k] && !(k in closed)) };
  });

function genuine(e: NostrEvent): boolean {
  try {
    return verifyEvent(e as Parameters<typeof verifyEvent>[0]);
  } catch {
    return false;
  }
}

/** The newest genuine version at each address. */
function newestVersions(events: NostrEvent[] = [], kind: number, pubkey: string): NostrEvent[] {
  const newest = new Map<string, NostrEvent>();
  const sorted = events
    .filter((e) => e.kind === kind && e.pubkey === pubkey)
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  for (const e of sorted) {
    const d = kind === 0 ? '' : tagValue(e, 'd');
    if ((d || kind === 0) && !newest.has(d) && genuine(e)) newest.set(d, e);
  }
  return [...newest.values()];
}

/** Whether the cook asked for this version to be deleted (NIP-09). */
function deletedBy(deletions: NostrEvent[] = [], pubkey: string) {
  const ids = new Set<string>();
  const addresses = new Map<string, number>();
  for (const e of deletions) {
    if (e.kind !== 5 || e.pubkey !== pubkey || !genuine(e)) continue;
    for (const [name, value] of e.tags) {
      if (name === 'e') ids.add(value);
      if (name === 'a') addresses.set(value, Math.max(addresses.get(value) ?? 0, e.created_at));
    }
  }
  return (e: NostrEvent) =>
    ids.has(e.id) ||
    (addresses.get(`${e.kind}:${e.pubkey}:${tagValue(e, 'd')}`) ?? -1) >= e.created_at;
}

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
    .map((e) => ({ recipe: kitchenRecipe(e), e }))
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
export function loadKitchenPage(deps: ReadDeps): Promise<Loaded> {
  const { pubkey } = deps;
  return reuse(`page:${pubkey}`, async (): Promise<{ value: Loaded; whole: boolean }> => {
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
    if (!record) return { value: { state: enough ? 'none' : 'unknown' }, whole: enough };
    const settings = readPageSettings(record);
    const deleted = deletedBy(events.deletions, pubkey);
    if (!settings?.on || deleted(record)) return { value: { state: 'none' }, whole: enough };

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
    const packs = new Map(
      newestVersions(more.events.packs, PACK_KIND, pubkey)
        .filter((e) => !deleted(e) && !e.tags.some((t) => t[0] === 'deleted'))
        .flatMap((e) => packCard(e) ?? [])
        .map((p) => [p.coordinate, p])
    );
    // The whole list, when someone has just loaded it, has the right order.
    const all = remembered<AllRecipes>(`all:${pubkey}`)?.recipes;
    // Fewer than asked for means a relay had no more to send.
    const everything = !!all || (enough && (events.recipes?.length ?? 0) < FIRST_RECIPES);
    const list = all ?? newest;
    const value: Loaded = {
      state: 'page',
      page: {
        pubkey,
        ...profileOf(events.profile, pubkey),
        featured: settings.featured.flatMap((a) => byAddress.get(a) ?? []).map(withoutText),
        collections: settings.collections
          .flatMap((a) => packs.get(a) ?? [])
          .map(({ coordinate, href, title, image, recipeCount }) => ({
            coordinate,
            href,
            title,
            image,
            recipeCount
          })),
        recipes: list.slice(0, RECIPES_AT_A_TIME).map(withoutText),
        complete: everything && more.enough && list.length <= RECIPES_AT_A_TIME
      }
    };
    return { value, whole: enough && more.enough };
  });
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
        if (!fresh.length) return result(true);
        until = Math.min(...fresh.map((e) => e.created_at));
      }
      return result(false);
    });
    const recipes = visibleRecipes(deps, events.recipes, events.deletions);
    return { value: { recipes, complete: enough }, whole: enough };
  });
}

export const profilePath = (pubkey: string) => `/user/${nip19.npubEncode(pubkey)}`;
