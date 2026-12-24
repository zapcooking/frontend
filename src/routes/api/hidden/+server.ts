/**
 * GET /api/hidden → { version: 1, accounts: [], posts: [], addresses: [] }
 *
 * What an admin has hidden for everyone, for this site and the phone apps, as
 * SHA-256 hashes and nothing else: no ids, reasons, notes or dates. Format and
 * rules for apps: docs/hidden-list.md.
 *
 * A failed read answers 503, never an empty list.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { HIDDEN_LIST_VERSION } from '$lib/hiddenList';
import { readHiddenHashes } from '$lib/hiddenList.server';

export const GET: RequestHandler = async ({ platform }) => {
  try {
    const list = await readHiddenHashes(platform?.env?.GATED_CONTENT ?? null);
    return json(
      { version: HIDDEN_LIST_VERSION, ...list },
      { headers: { 'Cache-Control': 'public, max-age=30' } }
    );
  } catch (err) {
    console.error('[hidden list] read failed:', err);
    return json(
      { error: 'unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
};
