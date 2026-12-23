/**
 * Candidates for the keto dinner draft: the cook's saved recipes and the
 * community catalog, with real recipe coordinates, plus the evidence for
 * each. Discovery and ranking run on the device. The only network reads
 * are the recipe events themselves and the published Nourish analyses;
 * no preference, goal or pantry data is sent anywhere.
 */

import type NDK from '@nostr-dev-kit/ndk';
import { computeContentHash } from '$lib/nourish/nourishRelay';
import { matchRecipeToPantry } from '$lib/pantry/matching';
import type { PantryItem } from '$lib/pantry/schema';
import { discoverRecipesForPlanning, type DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import { mergeCandidates, type KetoCandidateInput, type RecipeOrigin } from './draft';
import { lookupKetoEvidence, nourishLookupDeps, type CarbLookupDeps } from './nourishLookup';

export interface KetoDiscoveryDeps {
  discover(source: 'saved' | 'explore'): Promise<DiscoveredRecipe[]>;
  nourish: CarbLookupDeps;
  hash(content: string): Promise<string>;
}

export function defaultKetoDiscoveryDeps(ndk: NDK, pubkey: string): KetoDiscoveryDeps {
  return {
    discover: (source) => discoverRecipesForPlanning({ ndk, pubkey, source }),
    nourish: nourishLookupDeps(ndk),
    hash: computeContentHash
  };
}

export async function discoverKetoCandidates(opts: {
  deps: KetoDiscoveryDeps;
  /** Saved "pantry first" (beta): rank pantry matches higher, on this device only. */
  pantry?: Array<Pick<PantryItem, 'name' | 'normalizedName'>>;
}): Promise<KetoCandidateInput[]> {
  const { deps } = opts;
  const load = (source: 'saved' | 'explore') =>
    deps.discover(source).catch((err) => {
      console.warn('[KetoDraft] discovery failed', source, err);
      return [] as DiscoveredRecipe[];
    });
  const [saved, community] = await Promise.all([load('saved'), load('explore')]);

  const tag = (list: DiscoveredRecipe[], origin: RecipeOrigin) => list.map((r) => ({ r, origin }));
  const all = [...tag(saved, 'saved'), ...tag(community, 'community')];
  const hashes = new Map<string, string>();
  await Promise.all(
    all.map(async ({ r }) => {
      if (r.content && !hashes.has(r.a)) hashes.set(r.a, await deps.hash(r.content));
    })
  );

  const evidence = await lookupKetoEvidence(
    all.map(({ r }) => ({ a: r.a, tags: r.tags, contentHash: hashes.get(r.a) ?? null })),
    deps.nourish
  );

  const pantry = opts.pantry ?? [];
  const toInput = ({ r, origin }: { r: DiscoveredRecipe; origin: RecipeOrigin }): KetoCandidateInput => {
    const c: KetoCandidateInput = {
      a: r.a,
      title: r.title,
      tags: r.tags,
      ingredients: r.ingredients,
      origin,
      evidence: evidence.get(r.a) ?? { authorTag: null, carbs: null }
    };
    if (r.prepTime) c.prepTime = r.prepTime;
    if (r.cookTime) c.cookTime = r.cookTime;
    if (r.servings) c.servings = r.servings;
    if (r.image) c.image = r.image;
    if (pantry.length) c.pantryMatchRatio = matchRecipeToPantry(r.ingredients, pantry).matchRatio;
    return c;
  };
  return mergeCandidates([
    all.filter((x) => x.origin === 'saved').map(toInput),
    all.filter((x) => x.origin === 'community').map(toInput)
  ]);
}
