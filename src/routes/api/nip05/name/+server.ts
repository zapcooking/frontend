/**
 * The zap.cooking name one account has, for its share links and its Membership page.
 *
 * GET /api/nip05/name?pubkey=<hex> -> { name: string | null, builtIn?: true }
 *
 * `builtIn`: the name is kept in our code, so its owner can't change it.
 *
 * 503, not cached, when Pantry can't say or the request can't be counted. 429 for a visitor who asks about many
 * accounts, so members' names can't be collected with a script. Only lookups that go
 * to Pantry count. Share links fall back to the ordinary short link.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { isBuiltInName, knownName, lookupName } from '$lib/handleDirectory.server';
import { countRequest } from '$lib/rateCounter.server';

const unavailable = () =>
  json(
    { error: "Names can't be checked right now" },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );

export const GET: RequestHandler = async ({ url, platform, getClientAddress }) => {
  const pubkey = url.searchParams.get('pubkey')?.toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(pubkey)) {
    return json({ error: 'Invalid pubkey format' }, { status: 400 });
  }
  if (!knownName(pubkey)) {
    let ip = '127.0.0.1';
    try {
      ip = getClientAddress();
    } catch {
      // No client address in some runtimes: they share one allowance.
    }
    const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
      ip,
      scope: 'nip05-name',
      perHour: 60,
      perDay: 200
    });
    if (refused === 'unavailable') return unavailable();
    if (refused) {
      return json(refused, {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(refused.retryAfter) }
      });
    }
  }
  const found = await lookupName(pubkey, platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET);
  if (!found.ok) return unavailable();
  const builtIn = found.value !== null && isBuiltInName(found.value);
  return json(
    { name: found.value, ...(builtIn && { builtIn }) },
    { headers: { 'Cache-Control': 'public, max-age=60' } }
  );
};
