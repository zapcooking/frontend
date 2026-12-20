/**
 * NIP-05 for @zap.cooking names.
 *
 * GET /.well-known/nostr.json?name=<name> -> { names: { <name>: <pubkey hex> } }
 *
 * `names` is empty when nobody has the name. If Pantry can't be reached the answer
 * is a 503 that isn't cached, so it's never mistaken for "no such name". Without
 * `name`, only the built-in names are listed, never the members'.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { STATIC_NAMES, lookupPubkey } from '$lib/handleDirectory.server';

const CORS = { 'Access-Control-Allow-Origin': '*' };

export const GET: RequestHandler = async ({ url }) => {
  const asked = url.searchParams.get('name');
  if (!asked) {
    return json(
      { names: STATIC_NAMES },
      { headers: { ...CORS, 'Cache-Control': 'public, max-age=300' } }
    );
  }

  const name = asked.trim().toLowerCase();
  const found = await lookupPubkey(name);
  if (!found.ok) {
    return json(
      { error: "Names can't be checked right now" },
      { status: 503, headers: { ...CORS, 'Cache-Control': 'no-store' } }
    );
  }
  return json(
    { names: found.value ? { [name]: found.value } : {} },
    {
      headers: { ...CORS, 'Cache-Control': `public, max-age=${found.value ? 300 : 60}` }
    }
  );
};
