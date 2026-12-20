/**
 * The zap.cooking name one account has, for its share links.
 *
 * GET /api/nip05/name?pubkey=<hex> -> { name: string | null }
 *
 * 503, not cached, when Pantry can't say.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { lookupName } from '$lib/handleDirectory.server';

export const GET: RequestHandler = async ({ url, platform }) => {
  const pubkey = url.searchParams.get('pubkey')?.toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(pubkey)) {
    return json({ error: 'Invalid pubkey format' }, { status: 400 });
  }
  const found = await lookupName(pubkey, platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET);
  if (!found.ok) {
    return json(
      { error: "Names can't be checked right now" },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  return json({ name: found.value }, { headers: { 'Cache-Control': 'public, max-age=60' } });
};
