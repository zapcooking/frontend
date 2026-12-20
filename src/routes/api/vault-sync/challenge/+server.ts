/**
 * POST /api/vault-sync/challenge → { challenge, expiresAt }
 *
 * Stateless HMAC challenge issuance for vault-sync assertions (see
 * $lib/server/vaultSync/challenge.server.ts). Rate-limited per IP.
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { issueChallenge } from '$lib/server/vaultSync/challenge.server';
import { getEnv } from '$lib/server/vaultSync/common.server';
import { countRequest } from '$lib/rateCounter.server';

export const POST: RequestHandler = async ({ platform, getClientAddress }) => {
  const env = getEnv(platform);
  if (!env) return json({ error: 'not_configured' }, { status: 503 });

  // If it can't be counted, it's allowed: a fault in that database must not stop
  // anyone signing in. The passkey check still protects every copy.
  const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
    ip: getClientAddress(),
    scope: 'vault-sync-challenge',
    perHour: 30,
    perDay: 100
  });
  if (refused && refused !== 'unavailable') return json(refused, { status: 429 });

  return json(await issueChallenge(env.secret));
};
