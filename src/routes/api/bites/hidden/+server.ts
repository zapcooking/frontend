/**
 * GET /api/bites/hidden → { version: 1, pubkeys: [], addresses: [], ids: [] }
 *
 * The hidden list this site uses, for the phone apps: a bad clip then goes from
 * them too after a deploy, with no app update. Format and rules for apps:
 * docs/bites-contract.md.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { HIDDEN_BITES } from '$lib/bites/hidden';

/** Goes up only if the format changes in a way an older app would misread. */
const VERSION = 1;

export const GET: RequestHandler = () =>
  json(
    { version: VERSION, ...HIDDEN_BITES },
    // Apps ask at most once an hour, so a copy may not be much older than a deploy.
    { headers: { 'Cache-Control': 'public, max-age=300' } }
  );
