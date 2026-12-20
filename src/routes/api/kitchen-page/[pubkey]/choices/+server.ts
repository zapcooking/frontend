/**
 * What an allowed account can put at the top of its page: exactly the recipes and Recipe
 * Packs the page would show. It works before there is a page.
 *
 * GET /api/kitchen-page/<hex>/choices -> { recipes, packs, complete }
 *
 * `complete` is false when too few relays answered.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { mayHaveKitchenPage } from '$lib/kitchenPage/access.server';
import { loadAllPacks, loadAllRecipes } from '$lib/kitchenPage/kitchenPage.server';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';

export const GET: RequestHandler = async ({ params, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  if (!mayHaveKitchenPage(env, pubkey)) return json({ error: 'Not found' }, { status: 404 });

  const moderation = await loadReadsModerationLists(platform?.env?.GATED_CONTENT ?? null);
  const [all, packs] = await Promise.all([
    loadAllRecipes({ pubkey, moderation }),
    loadAllPacks({ pubkey, moderation })
  ]);
  return json(
    {
      recipes: all.recipes.map(({ coordinate, title, image }) => ({ coordinate, title, image })),
      packs: packs.packs.map(({ coordinate, title, image, recipeCount }) => ({
        coordinate,
        title,
        image,
        recipeCount
      })),
      complete: all.complete && packs.complete
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
};
