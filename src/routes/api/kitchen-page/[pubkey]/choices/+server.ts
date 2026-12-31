/**
 * What a member can put at the top of its page: exactly the recipes and Recipe
 * Packs the page would show. It works before there is a page.
 *
 * GET /api/kitchen-page/<hex>/choices -> { recipes, packs, complete }
 *
 * `complete` is false when too few relays answered. 403 without a membership, and 503 when that
 * couldn't be checked.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { mayEditKitchenPage, mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { loadAllPacks, loadAllRecipes } from '$lib/kitchenPage/kitchenPage.server';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';

export const GET: RequestHandler = async ({ params, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  const refuse = (error: string, status: number) =>
    json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
  if (!mayShowKitchenPage(env, pubkey)) return refuse('Not found', 404);
  const mayEdit = await mayEditKitchenPage(env, pubkey);
  if (mayEdit === 'unknown') return refuse('Membership could not be checked', 503);
  if (mayEdit === 'no') return refuse('Membership required', 403);

  const moderation = await loadReadsModerationLists(platform?.env?.GATED_CONTENT ?? null);
  const [all, packs] = await Promise.all([
    loadAllRecipes({ pubkey, moderation }),
    loadAllPacks({ pubkey, moderation })
  ]);
  return json(
    {
      recipes: all.recipes.map(({ coordinate, title, image, original }) => ({
        coordinate,
        title,
        image,
        original
      })),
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
