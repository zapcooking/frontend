/**
 * Where a cook's public page is, for links from their recipes and profile.
 *
 * GET /api/kitchen-page/<hex> -> { path: string | null }
 *
 * The app only asks while pages are switched on.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { lookupName } from '$lib/handleDirectory.server';
import { mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { loadKitchenPage } from '$lib/kitchenPage/kitchenPage.server';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';

export const GET: RequestHandler = async ({ params, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  const answer = (path: string | null, known = true) =>
    json({ path }, { headers: { 'Cache-Control': known ? 'public, max-age=60' : 'no-store' } });
  if (!mayShowKitchenPage(env, pubkey)) return answer(null);

  const name = await lookupName(pubkey, env.RELAY_API_SECRET);
  if (!name.ok) return answer(null, false);
  if (!name.value) return answer(null);
  const moderation = await loadReadsModerationLists(platform?.env?.GATED_CONTENT ?? null);
  const { state } = await loadKitchenPage({ pubkey, moderation });
  return answer(state === 'page' ? `/kitchen/${name.value}` : null, state !== 'unknown');
};
