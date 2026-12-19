/**
 * The zap.cooking name one account has, for its share links.
 *
 * GET /api/nip05/name?pubkey=<hex> -> { name: string | null }
 *
 * 503, not cached, when Pantry can't say. 429 for a visitor who asks about many
 * accounts, so members' names can't be collected with a script. Only lookups that go
 * to Pantry count. Share links fall back to the ordinary short link.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { knownName, lookupName } from '$lib/handleDirectory.server';
import { checkPerIpRateLimit } from '$lib/ipRateLimit.server';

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
    const rate = await checkPerIpRateLimit(platform?.env?.NOURISH_FLAGS, {
      ip,
      scope: 'nip05-name',
      perHour: 60,
      perDay: 200
    });
    if (rate.limited) {
      return json(rate.body, {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(rate.body.retryAfter) }
      });
    }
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
