/**
 * Whether an account can have a public page, whether it can change it, and the name it's at.
 *
 * GET /api/kitchen-page/<hex>/editor -> { allowed, editing, name, nameKnown }
 *
 * `allowed`: pages are open to this account. `editing`: `yes` for a member, `no`, or `unknown`
 * when the membership couldn't be checked. `nameKnown` is false when the name couldn't be
 * looked up. This gives away nothing new: /api/membership says who is a member, and
 * /kitchen/<name> already answers differently for an allowed account.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { lookupName } from '$lib/handleDirectory.server';
import { mayEditKitchenPage, mayShowKitchenPage } from '$lib/kitchenPage/access.server';

export const GET: RequestHandler = async ({ params }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  const headers = { 'Cache-Control': 'no-store' };
  if (!mayShowKitchenPage(env, pubkey))
    return json({ allowed: false, editing: 'no', name: null, nameKnown: true }, { headers });
  const [editing, name] = await Promise.all([
    mayEditKitchenPage(env, pubkey),
    lookupName(pubkey, env.RELAY_API_SECRET)
  ]);
  return json(
    { allowed: true, editing, name: name.ok ? name.value : null, nameKnown: name.ok },
    { headers }
  );
};
