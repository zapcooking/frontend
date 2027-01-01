/**
 * Loading for the Sous Chef cook page, through the app's existing code:
 * the recipe comes from relays the way the recipe page fetches it, and
 * Nourish evidence is read (never computed, published or cached) the way
 * the keto dinner draft reads it: this device's cache, then the published
 * analysis. Both take injectable deps so fixtures can drive them.
 */

import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { parseCoordinate } from '$lib/coordinate';
import { isHiddenRecipeCoordinate } from '$lib/consts';
import { isRecipeLike } from '$lib/addressRoute';
import { fetchEventWithRelayHints } from '$lib/eventFetch';
import { openRecipe } from '$lib/openRecipe';
import { getNourishCache } from '$lib/nourish/cache';
import { ensurePantryRelaySet } from '$lib/nourish/nourishDiscovery';
import { buildNourishDTag, computeContentHash, parseNourishEvent } from '$lib/nourish/nourishRelay';
import {
  NOURISH_PROMPT_VERSION,
  NOURISH_SERVICE_PUBKEY,
  type NourishMacros,
  type NourishScores
} from '$lib/nourish/types';
import { COOKABLE_RECIPE_KIND } from './context';

export type CookLoadedEvent = Pick<NDKEvent, 'content' | 'tags' | 'pubkey' | 'kind'> & {
  id?: string;
  relay?: { url?: string };
  onRelays?: Array<{ url?: string }>;
  _pantryRepost?: true;
};

export interface LoadedRecipe {
  title: string;
  content: string;
  image: string | null;
  /** naddr-free link back to the recipe page is built by the page. */
  pubkey: string;
  identifier: string;
  /** Preserved so callers can run `isPantryOnly(recipe.event)` live at tap time. */
  event?: CookLoadedEvent;
}

export type RecipeLoadResult =
  | { status: 'ok'; recipe: LoadedRecipe }
  | { status: 'invalid' }
  | { status: 'not-found' }
  | { status: 'not-a-recipe' };

export interface RecipeLoadDeps {
  fetchRecipe(filter: {
    kinds: number[];
    authors: string[];
    '#d': string[];
  }): Promise<CookLoadedEvent | null>;
}

export async function loadRecipeForCooking(
  a: string | null,
  deps: RecipeLoadDeps
): Promise<RecipeLoadResult> {
  const c = a ? parseCoordinate(a) : null;
  if (!c || Number(c.kind) !== COOKABLE_RECIPE_KIND || !c.identifier) return { status: 'invalid' };
  if (isHiddenRecipeCoordinate(COOKABLE_RECIPE_KIND, c.pubkey, c.identifier))
    return { status: 'not-found' };
  let event: Awaited<ReturnType<RecipeLoadDeps['fetchRecipe']>> = null;
  try {
    event = await deps.fetchRecipe({
      kinds: [COOKABLE_RECIPE_KIND],
      authors: [c.pubkey],
      '#d': [c.identifier]
    });
  } catch {
    event = null;
  }
  if (!event || event.pubkey !== c.pubkey) return { status: 'not-found' };
  if (!isRecipeLike({ tags: event.tags, content: event.content }))
    return { status: 'not-a-recipe' };
  const tag = (name: string) => event?.tags.find((t) => t[0] === name)?.[1] || null;
  return {
    status: 'ok',
    recipe: {
      title: tag('title') || c.identifier,
      content: event.content || '',
      image: tag('image'),
      pubkey: c.pubkey,
      identifier: c.identifier,
      event
    }
  };
}

export function recipeLoadDeps(ndk: NDK): RecipeLoadDeps {
  return {
    fetchRecipe: (filter) =>
      openRecipe(
        ndk,
        { kind: filter.kinds[0], pubkey: filter.authors[0], identifier: filter['#d'][0] },
        fetchEventWithRelayHints(ndk, filter, { timeoutMs: 10_000 })
      )
  };
}

// ── Nourish evidence (read-only) ──

export interface NourishEvidence {
  scores: Pick<NourishScores, 'overall' | 'summary'> | null;
  macros: NourishMacros | null;
  source: 'device' | 'nourish';
  /** False when the analysis was made for different recipe text than the recipe has now. */
  current: boolean;
}

export interface NourishReadDeps {
  readDevice(
    pubkey: string,
    dTag: string
  ): { scores?: NourishScores; macros?: NourishMacros; contentHash?: string } | null;
  fetchPublished(
    pubkey: string,
    dTag: string
  ): Promise<{ scores?: NourishScores; macros?: NourishMacros; contentHash?: string } | null>;
  hash(content: string): Promise<string>;
}

export async function readNourishEvidence(
  recipe: Pick<LoadedRecipe, 'pubkey' | 'identifier' | 'content'>,
  deps: NourishReadDeps,
  opts: {
    /** When this device's analysis is for other recipe text, look for a published one that matches. */
    preferCurrent?: boolean;
  } = {}
): Promise<NourishEvidence | null> {
  let source: NourishEvidence['source'] = 'device';
  let stored = deps.readDevice(recipe.pubkey, recipe.identifier);
  if (!stored?.scores && !stored?.macros) {
    source = 'nourish';
    try {
      stored = await deps.fetchPublished(recipe.pubkey, recipe.identifier);
    } catch {
      stored = null;
    }
  }
  if (!stored || (!stored.scores && !stored.macros)) return null;
  let current = false;
  try {
    const hash = await deps.hash(recipe.content);
    current = Boolean(stored.contentHash) && stored.contentHash === hash;
    if (!current && opts.preferCurrent && source === 'device') {
      const published = await deps.fetchPublished(recipe.pubkey, recipe.identifier);
      if (published?.contentHash === hash && (published.scores || published.macros)) {
        stored = published;
        source = 'nourish';
        current = true;
      }
    }
  } catch {
    current = false;
  }
  return {
    scores: stored.scores
      ? { overall: stored.scores.overall, summary: stored.scores.summary }
      : null,
    macros: stored.macros ?? null,
    source,
    current
  };
}

const NOURISH_TIMEOUT_MS = 6000;

export function nourishReadDeps(ndk: NDK): NourishReadDeps {
  return {
    readDevice(pubkey, dTag) {
      const entry = getNourishCache({
        recipePubkey: pubkey,
        recipeDTag: dTag,
        promptVersion: NOURISH_PROMPT_VERSION
      });
      return entry
        ? { scores: entry.scores, macros: entry.macros, contentHash: entry.contentHash }
        : null;
    },
    async fetchPublished(pubkey, dTag) {
      const relaySet = await ensurePantryRelaySet(ndk);
      const filter = {
        kinds: [30078],
        authors: [NOURISH_SERVICE_PUBKEY],
        '#d': [buildNourishDTag(pubkey, dTag)]
      };
      const events = await Promise.race([
        ndk.fetchEvents(filter as never, undefined, relaySet),
        new Promise<Set<NDKEvent>>((resolve) =>
          setTimeout(() => resolve(new Set()), NOURISH_TIMEOUT_MS)
        )
      ]);
      let best: ReturnType<typeof parseNourishEvent> = null;
      for (const event of events) {
        if (event.pubkey !== NOURISH_SERVICE_PUBKEY) continue;
        const parsed = parseNourishEvent(event);
        if (!parsed || parsed.promptVersion !== NOURISH_PROMPT_VERSION) continue;
        if (!best || parsed.createdAt > best.createdAt) best = parsed;
      }
      return best
        ? { scores: best.scores, macros: best.macros, contentHash: best.contentHash }
        : null;
    },
    hash: computeContentHash
  };
}
