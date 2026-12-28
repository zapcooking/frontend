/**
 * The private list of recipes found on a cook's blog. Both are signed by the account itself
 * (NIP-98); nobody else can open it, staff included.
 *
 * GET    /api/kitchen-page/<hex>/blog-list -> { state: 'ready', host, recipes }
 *        `none`: there's no list. `disconnected`: it's from a blog that isn't connected to this
 *        account now. Also `unavailable`.
 * DELETE -> { state: 'none' }. Links the cook has already saved to their page stay.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { deleteList, openList, type ListDb } from '$lib/blogImport/list.server';
import { mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { provenBlog } from '$lib/kitchenPage/blogs.server';
import { verifyNip98 } from '$lib/nip98.server';
import { authFailedResponse } from '$lib/scheduleApi.server';

const headers = { 'Cache-Control': 'no-store' };
const answer = (body: object, status = 200) => json(body, { status, headers });

const signedByCook =
  (handle: (db: ListDb, pubkey: string) => Promise<Response>): RequestHandler =>
  async ({ params, request, platform }) => {
    const pubkey = params.pubkey?.toLowerCase() ?? '';
    if (!mayShowKitchenPage(env, pubkey)) return answer({ error: 'Not found' }, 404);
    const auth = await verifyNip98(request, { expectedPubkey: pubkey });
    if (!auth.ok) {
      console.warn(`[blog list] signed request refused (${auth.reason})`);
      return authFailedResponse(auth.reason);
    }
    try {
      const db = platform?.env?.SCHEDULER_DB;
      if (!db) throw new Error('no database');
      return await handle(db, pubkey);
    } catch (error) {
      console.error('[blog list] failed:', error);
      return answer({ state: 'unavailable' }, 503);
    }
  };

export const GET = signedByCook(async (db, pubkey) => {
  const host = (await provenBlog(db, pubkey))?.host ?? null;
  const list = await openList(db, pubkey, host);
  if (typeof list === 'string') return answer({ state: list });
  return answer({ state: 'ready', host, recipes: list.recipes });
});

export const DELETE = signedByCook(async (db, pubkey) => {
  await deleteList(db, pubkey);
  return answer({ state: 'none' });
});
