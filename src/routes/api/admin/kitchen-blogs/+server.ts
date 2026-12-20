/**
 * Blogs a person has to check by hand: the blog blocked us, or another account already has it.
 *
 * GET  -> { reviews }, oldest first, each with the exact link and code to look for.
 *      `link` is null when the account has no name, or it couldn't be looked up.
 * POST { id, saw: 'link' | 'code' | 'nothing', note?, move? } -> { ok: true }
 *      409 { error: 'taken' } when another account has the blog. `move: true` takes it from them.
 *
 * NIP-98 gated to ADMIN_PUBKEYS, like the other staff lists.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { lookupName } from '$lib/handleDirectory.server';
import { blogCode, blogLink, siteOf } from '$lib/kitchenPage/blogAddress';
import { closeReview, openReviews } from '$lib/kitchenPage/blogs.server';
import { verifyNip98 } from '$lib/nip98.server';

const MAX_NOTE = 500;

async function refuse(request: Request, bodyBytes?: Uint8Array) {
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS, bodyBytes });
  if (auth.ok) return { by: auth.pubkey };
  console.warn('[admin.kitchen-blogs.auth-failed]', {
    method: request.method,
    reason: auth.reason
  });
  return { response: json({ error: 'forbidden' }, { status: 403 }) };
}

export const GET: RequestHandler = async ({ request, platform }) => {
  const { response } = await refuse(request);
  if (response) return response;
  const db = platform?.env?.SCHEDULER_DB;
  if (!db) return json({ error: 'not_configured' }, { status: 500 });

  const reviews = await Promise.all(
    (await openReviews(db)).map(async (review) => {
      const name = await lookupName(review.pubkey, env.RELAY_API_SECRET);
      return {
        ...review,
        link: name.ok && name.value ? blogLink(name.value) : null,
        code: await blogCode(review.pubkey, siteOf(new URL(review.url).hostname))
      };
    })
  );
  return json({ reviews }, { headers: { 'Cache-Control': 'no-store' } });
};

export const POST: RequestHandler = async ({ request, platform }) => {
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  const { response, by } = await refuse(request, bodyBytes);
  if (response) return response;
  const db = platform?.env?.SCHEDULER_DB;
  if (!db) return json({ error: 'not_configured' }, { status: 500 });

  let body: { id?: unknown; saw?: unknown; note?: unknown; move?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    body = null;
  }
  const { id, saw, note = '', move } = body ?? {};
  if (
    !Number.isInteger(id) ||
    (saw !== 'link' && saw !== 'code' && saw !== 'nothing') ||
    typeof note !== 'string' ||
    note.length > MAX_NOTE
  )
    return json({ error: 'bad_request' }, { status: 400 });

  const result = await closeReview(db, id as number, by as string, {
    saw,
    note: note.trim(),
    move: move === true
  });
  if (result === 'not-found') return json({ error: 'not_found' }, { status: 404 });
  if (result === 'taken') return json({ error: 'taken' }, { status: 409 });
  return json({ ok: true });
};
