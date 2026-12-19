/** Links to a Bite, and from a Bite to its recipe. */
import type NDK from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import { isTaggedRecipe } from '$lib/consts';
import { KIND_ADDRESSABLE_SHORT, coordinateOf } from '$lib/nip71';
import { fetchRecipeEvent, parseRecipeAddress } from '$lib/streams/recipeCard';
import { coordinateHref } from '$lib/utils/eventUrl';

const RECIPE_PREFIX = '30023:';

/** `/{naddr}`, or `/{nevent}` for a kind 22 clip, with relay hints. */
export function biteHref(
  event: { id: string; kind?: number | null; pubkey: string; tags: string[][] },
  relays: string[] = []
): string {
  const hints = relays.filter((r) => r.startsWith('wss://')).slice(0, 3);
  // A kind 22 event can carry a `d` too, but relays only replace by it for 34236.
  const address = event.kind === KIND_ADDRESSABLE_SHORT ? coordinateOf(event) : null;
  return address
    ? `/${nip19.naddrEncode({ ...address, relays: hints })}`
    : `/${nip19.neventEncode({
        id: event.id,
        relays: hints,
        author: event.pubkey,
        kind: event.kind ?? undefined
      })}`;
}

/** The first `a` tag naming a recipe. Others (diVine's series) mean something else. */
export function linkedRecipe(tags: string[][]): string | null {
  return tags.find((t) => t[0] === 'a' && t[1]?.startsWith(RECIPE_PREFIX))?.[1] ?? null;
}

/** The recipe page for a clip's link, or null if it isn't a recipe we can find. */
export async function findRecipeHref(ndk: NDK, address: string): Promise<string | null> {
  const parsed = parseRecipeAddress(address);
  if (!parsed) return null;
  const event = await fetchRecipeEvent(ndk, address);
  if (!event || !isTaggedRecipe(event)) return null;
  return coordinateHref({ kind: parsed.kind, pubkey: parsed.pubkey, identifier: parsed.d });
}
