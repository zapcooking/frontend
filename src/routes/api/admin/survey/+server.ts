/**
 * /api/admin/survey — staff view of the survey on /support/survey.
 *
 * GET  → { survey_id, places, responses: [...] }, oldest first.
 * POST { pubkey, status: 'new' | 'paid' | 'declined' } → { ok: true }
 *      'new' is the undo. Leaving 'declined' takes a place again, so it is
 *      refused with 409 { error: 'full' } when every place is taken.
 *
 * NIP-98 gated to ADMIN_PUBKEYS on every read and every change, same as
 * /api/admin/deletion-requests. There is no payment code: zaps are sent by
 * hand from the admin's own wallet.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { verifyNip98 } from '$lib/nip98.server';
import { SURVEY_ID, SURVEY_PLACES } from '$lib/survey/questions';
import {
  SURVEY_STATUSES,
  listResponses,
  setResponseStatus,
  type SurveyStatus
} from '$lib/survey/responses.server';

export const GET: RequestHandler = async ({ request, platform }) => {
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS });
  if (!auth.ok) {
    console.warn('[admin.survey.auth-failed]', { method: 'GET', reason: auth.reason });
    return json({ error: 'forbidden' }, { status: 403 });
  }

  const db = platform?.env?.SCHEDULER_DB;
  if (!db) return json({ error: 'not_configured' }, { status: 500 });

  const responses = await listResponses(db, SURVEY_ID);
  return json({ survey_id: SURVEY_ID, places: SURVEY_PLACES, responses });
};

export const POST: RequestHandler = async ({ request, platform }) => {
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS, bodyBytes });
  if (!auth.ok) {
    console.warn('[admin.survey.auth-failed]', { method: 'POST', reason: auth.reason });
    return json({ error: 'forbidden' }, { status: 403 });
  }

  const db = platform?.env?.SCHEDULER_DB;
  if (!db) return json({ error: 'not_configured' }, { status: 500 });

  let pubkey: unknown;
  let status: unknown;
  try {
    ({ pubkey, status } = JSON.parse(new TextDecoder().decode(bodyBytes)));
  } catch {
    return json({ error: 'bad_request' }, { status: 400 });
  }
  if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
    return json({ error: 'bad_request' }, { status: 400 });
  }
  if (!SURVEY_STATUSES.includes(status as SurveyStatus)) {
    return json({ error: 'bad_request' }, { status: 400 });
  }

  const outcome = await setResponseStatus(
    db,
    SURVEY_ID,
    pubkey.toLowerCase(),
    status as SurveyStatus,
    Math.floor(Date.now() / 1000)
  );
  if (outcome === 'not_found') return json({ error: 'not_found' }, { status: 404 });
  if (outcome === 'full') return json({ error: 'full' }, { status: 409 });
  return json({ ok: true });
};
