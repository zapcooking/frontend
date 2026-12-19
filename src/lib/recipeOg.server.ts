/**
 * Server-only resolver for recipe Open Graph metadata used by the crawler
 * branch of the `handle` hook.
 *
 * Reuses the proven, NDK-free raw-WebSocket relay race from
 * `recipePackOg.server.ts` (the same code path that serves `/pack/[naddr]` OG
 * in production today). No NDK on the server — that keeps the worker bundle
 * small, which is the whole point: a bloated bundle OOM'd at build time and was
 * the root cause of the #454 500s.
 *
 * The slug may be an `naddr1…` (decode → identifier/pubkey/kind) or a raw hex
 * event id, mirroring `recipe/[slug]/+page.svelte`'s `loadData()`.
 */

import { nip19 } from 'nostr-tools';
import { raceRelays } from './recipePackOg.server';
import { GATED_RECIPE_KIND, isHiddenRecipeCoordinate, isHiddenRecipeEvent } from './consts';
import { ownRelayAddressOf, withOwnRelayCopy, type RecipeAddress } from './ownRelayRecipe';
import type { OgEventLike } from './recipeOgMeta';

/** Hard ceiling on the whole resolve so a wedged relay can never delay the
 * crawler response indefinitely. raceRelays already times out each socket at
 * 3.5s; this is belt-and-suspenders so the hook always settles fast. */
const RESOLVE_TIMEOUT_MS = 4000;

function toOgEvent(evt: unknown): OgEventLike | null {
  if (!evt || typeof evt !== 'object') return null;
  const e = evt as Record<string, unknown>;
  if (!Array.isArray(e.tags)) return null;
  return {
    tags: e.tags as string[][],
    content: typeof e.content === 'string' ? e.content : '',
    pubkey: typeof e.pubkey === 'string' ? e.pubkey : undefined,
    created_at: typeof e.created_at === 'number' ? e.created_at : undefined,
    kind: typeof e.kind === 'number' ? e.kind : undefined
  };
}

/** Public relays, plus our own for the recipes they don't have. */
const fetchAddress = (address: RecipeAddress, onPublicCopy: (event: unknown) => void) => {
  const publicCopy = raceRelays({
    kinds: [address.kind],
    authors: [address.pubkey],
    '#d': [address.identifier]
  }).then((event) => {
    onPublicCopy(event);
    return event;
  });
  return withOwnRelayCopy(publicCopy, address, { wrap: (e) => e });
};

async function resolveEvent(slug: string, onPublicCopy: (event: unknown) => void) {
  if (slug.startsWith('naddr1')) {
    let decoded;
    try {
      decoded = nip19.decode(slug);
    } catch {
      return null;
    }
    if (decoded.type !== 'naddr') return null;
    const pointer = decoded.data as nip19.AddressPointer;
    if (!pointer.identifier || !pointer.pubkey) return null;

    // Support both regular recipes (30023) and premium recipes (GATED_RECIPE_KIND).
    const recipeKind = pointer.kind === GATED_RECIPE_KIND ? GATED_RECIPE_KIND : 30023;
    // Hidden recipes get no OG card — skip the relay race entirely.
    if (isHiddenRecipeCoordinate(recipeKind, pointer.pubkey, pointer.identifier)) return null;
    const { pubkey, identifier } = pointer;
    return fetchAddress({ kind: recipeKind, pubkey, identifier }, onPublicCopy);
  }

  // Raw hex event id.
  if (!/^[0-9a-f]{64}$/i.test(slug)) return null;
  const event = await raceRelays({ ids: [slug] });
  if (event) return event;
  const address = await ownRelayAddressOf(slug, [30023, GATED_RECIPE_KIND]);
  return address ? fetchAddress(address, onPublicCopy) : null;
}

/**
 * Resolve a recipe or article event for OG rendering. Never throws and never
 * hangs past RESOLVE_TIMEOUT_MS — returns null on decode failure or not-found,
 * letting the caller emit safe fallback meta. If time runs out while our relay's
 * newer copy is still being checked, the public copy is used.
 */
export async function fetchRecipeEventForOg(slug: string): Promise<OgEventLike | null> {
  try {
    let publicCopy: unknown = null;
    const timeout = new Promise<unknown>((resolve) =>
      setTimeout(() => resolve(publicCopy), RESOLVE_TIMEOUT_MS)
    );
    const found = resolveEvent(slug, (event) => (publicCopy = event));
    const event = toOgEvent(await Promise.race([found, timeout]));
    return event && isHiddenRecipeEvent(event) ? null : event;
  } catch {
    return null;
  }
}
