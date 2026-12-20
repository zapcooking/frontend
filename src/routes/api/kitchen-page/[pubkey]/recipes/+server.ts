/**
 * All the recipes on a cook's public page, newest first.
 *
 * GET /api/kitchen-page/<hex>/recipes -> { recipes, complete }
 *
 * `complete` is false when too few relays answered; the page then offers to try again.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { mayHaveKitchenPage } from '$lib/kitchenPage/access.server';
import { loadAllRecipes, loadKitchenPage } from '$lib/kitchenPage/kitchenPage.server';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';

export const GET: RequestHandler = async ({ params, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  const missing = () => json({ error: 'Not found' }, { status: 404 });
  if (!mayHaveKitchenPage(env, pubkey)) return missing();

  const moderation = await loadReadsModerationLists(platform?.env?.GATED_CONTENT ?? null);
  const { state } = await loadKitchenPage({ pubkey, moderation });
  if (state === 'none') return missing();
  const all = await loadAllRecipes({ pubkey, moderation });
  return json(all, {
    headers: { 'Cache-Control': all.complete ? 'public, max-age=60' : 'no-store' }
  });
};
