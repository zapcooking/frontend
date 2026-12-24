/**
 * /api/admin/hidden: the "hide everywhere" list, for the two admins only.
 *
 * GET  → { items }, what is hidden and what was undone
 * POST → { item }
 *   { action: 'hide', type, value }
 *   { action: 'undo', type, value }
 *
 * NIP-98 auth on every request, same as /api/admin/reads-moderation.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { hideEverywhere, readHiddenItems, undoHide } from '$lib/hiddenList.server';
import { verifyNip98 } from '$lib/nip98.server';

const headers = { 'Cache-Control': 'no-store' };

export const GET: RequestHandler = async ({ request, platform }) => {
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS });
  if (!auth.ok) return json({ error: 'forbidden' }, { status: 403, headers });
  try {
    const items = await readHiddenItems(platform?.env?.GATED_CONTENT ?? null);
    return json({ items }, { headers });
  } catch (err) {
    console.error('[admin.hidden] read failed:', err);
    return json({ error: 'server_error' }, { status: 500, headers });
  }
};

export const POST: RequestHandler = async ({ request, platform }) => {
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS, bodyBytes });
  if (!auth.ok) return json({ error: 'forbidden' }, { status: 403, headers });

  let body: { action?: unknown; type?: unknown; value?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object') {
    return json({ error: 'Invalid JSON' }, { status: 400, headers });
  }

  const kv = platform?.env?.GATED_CONTENT ?? null;
  const target = { type: body.type, value: body.value };
  try {
    if (body.action === 'hide') {
      const result = await hideEverywhere(kv, target, auth.pubkey);
      if ('error' in result) return json(result, { status: 400, headers });
      console.log(`[admin.hidden] hide ${body.type} by=${auth.pubkey}`);
      return json(result, { headers });
    }
    if (body.action === 'undo') {
      const item = await undoHide(kv, target, auth.pubkey);
      if (!item) return json({ error: 'invalid_target' }, { status: 400, headers });
      console.log(`[admin.hidden] undo ${body.type} by=${auth.pubkey}`);
      return json({ item }, { headers });
    }
    return json({ error: 'Unknown action' }, { status: 400, headers });
  } catch (err) {
    console.error('[admin.hidden] error:', err);
    return json({ error: 'server_error' }, { status: 500, headers });
  }
};
