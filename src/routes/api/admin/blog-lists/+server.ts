/**
 * Staff load what the reader found on a cook's blog (scripts/blog-reader), so the cook can
 * choose from it. It can't be read back here: only the cook can open a list.
 *
 * POST { pubkey, recipes } -> { saved, elsewhere }
 *      Only titles, photo and page addresses, dates and reasons are kept, never recipe text.
 *      `elsewhere` counts pages that aren't saved, because they aren't on the cook's connected
 *      blog or their address is very long.
 *      409 `disconnected` without a connected blog, or when none of them are on it.
 *
 * NIP-98 gated to ADMIN_PUBKEYS.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { checkedList, saveList } from '$lib/blogImport/list.server';
import { mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { provenBlog } from '$lib/kitchenPage/blogs.server';
import { verifyNip98 } from '$lib/nip98.server';

/** Far more than 200 recipes need. The database takes 2 MB at a time. */
const MAX_BYTES = 1_000_000;

export const POST: RequestHandler = async ({ request, platform }) => {
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS, bodyBytes });
  if (!auth.ok) {
    console.warn('[admin.blog-lists.auth-failed]', { reason: auth.reason });
    return json({ error: 'forbidden' }, { status: 403 });
  }
  const db = platform?.env?.SCHEDULER_DB;
  if (!db) return json({ error: 'not_configured' }, { status: 500 });
  if (bodyBytes.length > MAX_BYTES) return json({ error: 'too_big' }, { status: 413 });

  let body: { pubkey?: unknown; recipes?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    body = null;
  }
  const pubkey = typeof body?.pubkey === 'string' ? body.pubkey : '';
  if (!mayShowKitchenPage(env, pubkey)) return json({ error: 'not_allowed' }, { status: 400 });
  const blog = await provenBlog(db, pubkey);
  if (!blog) return json({ error: 'disconnected' }, { status: 409 });
  const list = checkedList(body?.recipes, blog.host);
  if (!list) return json({ error: 'bad_request' }, { status: 400 });
  if (!list.recipes.length) return json({ error: 'disconnected' }, { status: 409 });
  await saveList(db, pubkey, blog.host, list.recipes);
  return json({ saved: list.recipes.length, elsewhere: list.elsewhere });
};
