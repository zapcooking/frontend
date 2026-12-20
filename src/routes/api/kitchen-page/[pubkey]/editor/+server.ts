/**
 * Whether an account can have a public page, and the name it would be at.
 *
 * GET /api/kitchen-page/<hex>/editor -> { allowed, name, nameKnown }
 *
 * `nameKnown` is false when the name couldn't be looked up. This gives away nothing new:
 * /kitchen/<name> already answers differently for an allowed account.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { lookupName } from '$lib/handleDirectory.server';
import { mayHaveKitchenPage } from '$lib/kitchenPage/access.server';

export const GET: RequestHandler = async ({ params }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  const headers = { 'Cache-Control': 'no-store' };
  if (!mayHaveKitchenPage(env, pubkey))
    return json({ allowed: false, name: null, nameKnown: true }, { headers });
  const name = await lookupName(pubkey, env.RELAY_API_SECRET);
  return json(
    { allowed: true, name: name.ok ? name.value : null, nameKnown: name.ok },
    { headers }
  );
};
