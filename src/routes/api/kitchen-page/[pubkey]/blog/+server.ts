/**
 * The blog an allowed account has shown is theirs.
 *
 * GET  /api/kitchen-page/<hex>/blog -> { host } (null when there's none)
 *      Not signed: a proven blog is public, and the account is told so before it checks.
 * POST { blog } -> opens that homepage and looks for the account's link or code
 *      -> { state, host?, to? }, see BlogCheck. Also `invalid`, `path`, `limit`, `member` (needs Cook+) and
 *      `unavailable`. Signed by the account itself (NIP-98). At most 10 in each clock hour.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { mayEditKitchenPage, mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { blogAddress } from '$lib/kitchenPage/blogAddress';
import { checkBlog, provenBlog } from '$lib/kitchenPage/blogs.server';
import { verifyNip98 } from '$lib/nip98.server';
import { countRequest } from '$lib/rateCounter.server';
import { authFailedResponse } from '$lib/scheduleApi.server';

const PER_HOUR = 10;
const headers = { 'Cache-Control': 'no-store' };
const answer = (body: object, status = 200) => json(body, { status, headers });

export const GET: RequestHandler = async ({ params, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  if (!mayShowKitchenPage(env, pubkey)) return answer({ error: 'Not found' }, 404);
  try {
    const db = platform?.env?.SCHEDULER_DB;
    if (!db) throw new Error('no database');
    const blog = await provenBlog(db, pubkey);
    return answer({ host: blog?.host ?? null });
  } catch (error) {
    console.error('[kitchen blog] Could not look up a blog:', error);
    return answer({ state: 'unavailable' }, 503);
  }
};

export const POST: RequestHandler = async ({ params, request, platform }) => {
  const pubkey = params.pubkey?.toLowerCase() ?? '';
  if (!mayShowKitchenPage(env, pubkey)) return answer({ error: 'Not found' }, 404);

  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  const auth = await verifyNip98(request, { expectedPubkey: pubkey, bodyBytes });
  if (!auth.ok) {
    console.warn(`[kitchen blog] signed request refused (${auth.reason})`);
    return authFailedResponse(auth.reason);
  }
  const mayEdit = await mayEditKitchenPage(env, pubkey);
  if (mayEdit === 'unknown') return answer({ state: 'unavailable' }, 503);
  if (mayEdit === 'no') return answer({ state: 'member' }, 403);
  let typed: unknown;
  try {
    typed = JSON.parse(new TextDecoder().decode(bodyBytes))?.blog;
  } catch {
    typed = null;
  }
  const blog = blogAddress(typeof typed === 'string' ? typed : '');
  if (!blog.ok) return answer({ state: blog.reason }, 400);

  const db = platform?.env?.SCHEDULER_DB;
  const refused = await countRequest(db, {
    ip: pubkey,
    scope: 'kitchen-blog',
    perHour: PER_HOUR,
    perDay: PER_HOUR * 24
  });
  if (refused === 'unavailable' || !db) return answer({ state: 'unavailable' }, 503);
  if (refused) return answer({ state: 'limit' }, 429);
  try {
    return answer(await checkBlog({ db, pubkey, blog, apiSecret: env.RELAY_API_SECRET }));
  } catch (error) {
    console.error('[kitchen blog] Check failed:', error);
    return answer({ state: 'unavailable' }, 503);
  }
};
