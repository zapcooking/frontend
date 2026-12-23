/**
 * Finds Keepers (and, separately, community recipes) that fit a request.
 * Everything is worked out on the device. The only network use is reading
 * recipe events from relays, as opening a recipe does: no API route, no AI,
 * and nothing published.
 */
import type NDK from '@nostr-dev-kit/ndk';
import { NDKSubscriptionCacheUsage, type NDKEvent } from '@nostr-dev-kit/ndk';
import { isRecipeLike } from '$lib/addressRoute';
import { isDiscoveryExcluded } from '$lib/discovery/exclusion';
import { buildPoolRelaySet } from '$lib/eventFetch';
import { isDinnerCandidate } from '$lib/mealplan/ketoDraft/draft';
import { isRecipeEligibleForSlot } from '$lib/mealplan/slotEligibility';
import { computeContentHash } from '$lib/nourish/nourishRelay';
import { parseCoordinate } from '$lib/coordinate';
import { recipeSections } from '$lib/recipe/sections';
import {
  candidateFromEvent,
  discoverRecipesForPlanning,
  type DiscoveredRecipe
} from '$lib/services/recipeDiscoveryService';
import { keeperAddress, type Keeper } from './keepers';
import type { KeeperRequest } from './request';
import { strictTotalMinutes } from './time';

const RELAY_TIMEOUT_MS = 8000;
/** Extra wait for slower relays, only while a wanted recipe is still missing. */
const MISSING_GRACE_MS = 3000;
const ADDRESSES_PER_REQUEST = 20;
export const MAX_OTHER_RECIPES = 3;
/** Extra community picks to check, in case some are gone or no longer fit. */
const OTHER_RECIPES_TO_CHECK = 9;

export type RecipeEvent = Pick<NDKEvent, 'kind' | 'pubkey' | 'content' | 'tags' | 'created_at'>;

export interface KeeperDeps {
  /** The current versions on relays (never only this device's copy), by address. */
  fetchCurrent(addresses: string[]): Promise<Map<string, RecipeEvent>>;
  discoverCommunity(): Promise<DiscoveredRecipe[]>;
  hash(content: string): Promise<string>;
}

export interface FoundRecipe {
  a: string;
  title: string;
  image: string | null;
  /** Prep + cook, or null unless the recipe plainly states both. */
  minutes: number | null;
  /** The recipe's yield as written. */
  servings: string | null;
  /** The current version, for adding it to groceries. */
  event?: RecipeEvent;
}

export interface KeeperMatch extends FoundRecipe {
  /** The recipe text is different from when it was saved. */
  changed: boolean;
}

/** A usable public recipe, or null when it was deleted, emptied, hidden or isn't a recipe any more. */
export function readableRecipe(event: RecipeEvent | undefined): DiscoveredRecipe | null {
  if (!event || !event.content?.trim()) return null;
  if (event.tags.some((t) => t[0] === 'deleted')) return null;
  if (!isRecipeLike({ tags: event.tags, content: event.content })) return null;
  return candidateFromEvent(event as NDKEvent);
}

export function toFound(recipe: DiscoveredRecipe, a: string): FoundRecipe {
  return {
    a,
    title: recipe.title,
    image: recipe.image ?? null,
    minutes: strictTotalMinutes(recipe),
    servings: recipe.servings ?? null
  };
}

type FitFields = Pick<DiscoveredRecipe, 'title' | 'tags' | 'prepTime' | 'cookTime'>;

export function fitsRequest(recipe: FitFields, request: KeeperRequest): boolean {
  if (request.maxMinutes) {
    const minutes = strictTotalMinutes(recipe);
    if (minutes === null || minutes > request.maxMinutes.value) return false;
  }
  return fitsMeal(recipe, request);
}

function fitsMeal(recipe: FitFields, request: KeeperRequest): boolean {
  switch (request.meal) {
    case null:
      return true;
    case 'breakfast':
    case 'snack':
      return isRecipeEligibleForSlot(recipe, request.meal);
    default:
      return isDinnerCandidate(recipe);
  }
}

export interface KeeperLookup {
  matches: KeeperMatch[];
  /** Saved Keepers the relays didn't return in a usable form. */
  notLoaded: number;
  /** Right meal, but left out of a timed request because the total time isn't clear. */
  unclearTime: number;
}

/** Keepers that fit, most recently saved first. Never removes one. */
export async function findKeepers(
  keepers: readonly Keeper[],
  request: KeeperRequest,
  deps: KeeperDeps
): Promise<KeeperLookup> {
  if (!keepers.length) return { matches: [], notLoaded: 0, unclearTime: 0 };
  const current = await deps.fetchCurrent(keepers.map((k) => k.a)).catch(() => new Map());
  const matches: KeeperMatch[] = [];
  let notLoaded = 0;
  let unclearTime = 0;
  for (const keeper of [...keepers].reverse()) {
    const event = current.get(keeper.a);
    const recipe = readableRecipe(event);
    if (!recipe) {
      notLoaded++;
      continue;
    }
    if (!fitsRequest(recipe, request)) {
      if (request.maxMinutes && strictTotalMinutes(recipe) === null && fitsMeal(recipe, request)) {
        unclearTime++;
      }
      continue;
    }
    matches.push({
      ...toFound(recipe, keeper.a),
      event,
      changed: (await deps.hash(event.content)) !== keeper.hash
    });
  }
  return { matches, notLoaded, unclearTime };
}

export function canCook(content: string | undefined): boolean {
  return recipeSections(content ?? '').directions.some((phase) => phase.steps.length > 0);
}

/**
 * Up to three community recipes that pass the same filters. Ones the author
 * tagged for dinner come first, then the order is by title and address, so
 * it never depends on which relay answered first.
 */
export async function findOtherRecipes(
  keepers: readonly Keeper[],
  request: KeeperRequest,
  deps: KeeperDeps
): Promise<FoundRecipe[]> {
  const saved = new Set(keepers.map((k) => k.a));
  const taggedDinner = (r: DiscoveredRecipe) =>
    request.meal === 'dinner' && r.tags.some((t) => /\bdinner$/i.test(t)) ? 0 : 1;
  const fitting = (await deps.discoverCommunity())
    .map((r) => ({ r, a: keeperAddress(r.a) }))
    .filter(
      (x): x is { r: DiscoveredRecipe; a: string } =>
        x.a !== null && !saved.has(x.a) && fitsRequest(x.r, request) && canCook(x.r.content)
    )
    .sort(
      (x, y) =>
        taggedDinner(x.r) - taggedDinner(y.r) ||
        x.r.title.localeCompare(y.r.title) ||
        x.a.localeCompare(y.a)
    )
    .slice(0, OTHER_RECIPES_TO_CHECK);
  if (!fitting.length) return [];
  // Discovery may include this device's copies: confirm each is still there and still fits.
  const current = await deps.fetchCurrent(fitting.map((x) => x.a));
  const out: FoundRecipe[] = [];
  for (const { a } of fitting) {
    const event = current.get(a);
    const recipe = readableRecipe(event);
    if (!recipe || !fitsRequest(recipe, request) || !canCook(event?.content)) continue;
    out.push({ ...toFound(recipe, a), event });
    if (out.length === MAX_OTHER_RECIPES) break;
  }
  return out;
}

export interface KeeperListItem {
  keeper: Keeper;
  /** Null when the relays didn't return it. */
  recipe: FoundRecipe | null;
}

/** Titles and times for My Kitchen, most recently saved first. */
export async function loadKeeperList(
  keepers: readonly Keeper[],
  deps: Pick<KeeperDeps, 'fetchCurrent'>
): Promise<KeeperListItem[]> {
  const current = keepers.length
    ? await deps.fetchCurrent(keepers.map((k) => k.a)).catch(() => new Map())
    : new Map();
  return [...keepers].reverse().map((keeper) => {
    const recipe = readableRecipe(current.get(keeper.a));
    return { keeper, recipe: recipe ? toFound(recipe, keeper.a) : null };
  });
}

/** The address name, shown when a recipe can't be loaded. */
export function keeperFallbackTitle(a: string): string {
  return parseCoordinate(a)?.identifier || 'Recipe';
}

// ── Relay reads ──

/**
 * Newest version of each address across the connected relays. Skips the
 * NDK cache on purpose: a cached copy can't show that a recipe was edited or
 * deleted. Resolves with what arrived when relays are slow.
 *
 * NDK's `eose` fires once about half the relays have answered, so a recipe held
 * by a slower one would look missing: keep listening a little longer for those.
 */
export async function fetchCurrentRecipes(
  ndk: NDK,
  addresses: readonly string[],
  timeoutMs = RELAY_TIMEOUT_MS
): Promise<Map<string, RecipeEvent>> {
  const wanted = new Set(addresses);
  const out = new Map<string, RecipeEvent>();
  const chunks: string[][] = [];
  for (let i = 0; i < addresses.length; i += ADDRESSES_PER_REQUEST) {
    chunks.push(addresses.slice(i, i + ADDRESSES_PER_REQUEST));
  }
  await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise<void>((resolve) => {
          const parts = chunk.map(parseCoordinate).filter((c) => c !== null);
          if (!parts.length) return resolve();
          const sub = ndk.subscribe(
            {
              kinds: [30023],
              authors: [...new Set(parts.map((c) => c.pubkey))],
              '#d': [...new Set(parts.map((c) => c.identifier))]
            },
            { closeOnEose: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
            buildPoolRelaySet(ndk),
            false
          );
          let answered = false;
          let grace: ReturnType<typeof setTimeout> | undefined;
          const complete = () => chunk.every((a) => out.has(a));
          const done = () => {
            clearTimeout(timer);
            clearTimeout(grace);
            sub.stop();
            resolve();
          };
          const timer = setTimeout(done, timeoutMs);
          sub.on('event', (event: NDKEvent) => {
            const d = event.tags.find((t) => t[0] === 'd')?.[1];
            const a = d ? keeperAddress(`${event.kind}:${event.pubkey}:${d}`) : null;
            if (!a || !wanted.has(a)) return;
            const seen = out.get(a);
            if (!seen || (seen.created_at ?? 0) < (event.created_at ?? 0)) out.set(a, event);
            if (answered && complete()) done();
          });
          sub.on('eose', () => {
            answered = true;
            if (complete()) done();
            else grace ??= setTimeout(done, MISSING_GRACE_MS);
          });
          void sub.start();
        })
    )
  );
  return out;
}

export function keeperDeps(ndk: NDK, pubkey: string): KeeperDeps {
  return {
    fetchCurrent: (addresses) => fetchCurrentRecipes(ndk, addresses),
    discoverCommunity: async () =>
      (await discoverRecipesForPlanning({ ndk, pubkey, source: 'explore' })).filter(
        (r) => !isDiscoveryExcluded(parseCoordinate(r.a)?.pubkey ?? '')
      ),
    hash: computeContentHash
  };
}
