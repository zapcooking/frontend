/**
 * The survey on /support/survey.
 *
 * GET /api/survey
 *   → 200 { open, places_left }. Nothing else: no counts, nothing about anyone.
 *
 * POST /api/survey
 *   Body: { answers: { <question id>: string }, call_ok?: boolean }
 *   → 201 { status: 'sent' }
 *   → 409 { error: 'already_answered' }   this account has answered; nothing changed
 *   → 409 { error: 'full' }               every place is taken
 *   → 403 { error: 'closed' }             SURVEY_ENABLED is not "true"
 *   → 400 { error: 'bad_request' | 'unknown_question' | 'bad_choice' | 'too_long' | 'missing_answer' }
 *   → 401 { error: 'auth_failed' }, 413 { error: 'too_large' }, 429 { error: 'rate_limited' }
 *
 * The person is whoever signed the NIP-98 header, and nobody else: a pubkey
 * in the body is ignored, because a pubkey is public and anyone could name one.
 *
 * Answers and pubkeys are never logged and never published to Nostr.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { verifyNip98 } from '$lib/nip98.server';
import { authFailedResponse } from '$lib/scheduleApi.server';
import { checkPerIpRateLimit } from '$lib/ipRateLimit.server';
import { SURVEY_ID } from '$lib/survey/questions';
import { MAX_BODY_BYTES, validateSubmission } from '$lib/survey/validate';
import { placesLeft, saveResponse, surveyEnabled } from '$lib/survey/responses.server';

const PER_HOUR = 10;
const PER_DAY = 30;

function isOpen(platform: App.Platform | undefined): boolean {
  return surveyEnabled(platform?.env?.SURVEY_ENABLED ?? env.SURVEY_ENABLED);
}

export const GET: RequestHandler = async ({ platform }) => {
  if (!isOpen(platform)) return json({ open: false, places_left: false });
  const db = platform?.env?.SCHEDULER_DB;
  if (!db) {
    console.error('[Survey] SCHEDULER_DB not configured');
    return json({ error: 'not_configured' }, { status: 500 });
  }
  try {
    return json({ open: true, places_left: await placesLeft(db, SURVEY_ID) });
  } catch (error) {
    console.error(`[Survey] status read failed: ${(error as Error)?.name ?? 'error'}`);
    return json({ error: 'server_error' }, { status: 500 });
  }
};

export const POST: RequestHandler = async ({ request, platform, getClientAddress }) => {
  if (!isOpen(platform)) return json({ error: 'closed' }, { status: 403 });

  const db = platform?.env?.SCHEDULER_DB;
  if (!db) {
    console.error('[Survey] SCHEDULER_DB not configured');
    return json({ error: 'not_configured' }, { status: 500 });
  }

  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (declared > MAX_BODY_BYTES) return json({ error: 'too_large' }, { status: 413 });

  // Body read ONCE: the same bytes feed the payload-hash check and the parse.
  let bodyBytes: Uint8Array;
  try {
    bodyBytes = new Uint8Array(await request.arrayBuffer());
  } catch {
    return json({ error: 'bad_request' }, { status: 400 });
  }
  if (bodyBytes.byteLength > MAX_BODY_BYTES) return json({ error: 'too_large' }, { status: 413 });

  let ip = '127.0.0.1';
  try {
    ip = getClientAddress();
  } catch {
    // Local dev / missing CF headers.
  }
  const rlKv = platform?.env?.NOURISH_FLAGS;
  if (!rlKv) console.warn('[Survey] NOURISH_FLAGS KV not bound: rate limiting is off');
  const rl = await checkPerIpRateLimit(rlKv, {
    ip,
    scope: 'survey',
    perHour: PER_HOUR,
    perDay: PER_DAY
  });
  if (rl.limited) return json(rl.body, { status: 429 });

  const auth = await verifyNip98(request, { bodyBytes });
  if (!auth.ok) {
    console.warn(`[Survey] NIP-98 rejected (${auth.reason})`);
    return authFailedResponse(auth.reason);
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return json({ error: 'bad_request' }, { status: 400 });
  }
  const checked = validateSubmission(body);
  if (!checked.ok) return json({ error: checked.error }, { status: 400 });

  try {
    const outcome = await saveResponse(
      db,
      {
        surveyId: SURVEY_ID,
        pubkey: auth.pubkey.toLowerCase(),
        answers: checked.answers,
        callOk: checked.callOk
      },
      Math.floor(Date.now() / 1000)
    );
    console.log(`[Survey] submission outcome=${outcome}`);
    if (outcome === 'saved') return json({ status: 'sent' }, { status: 201 });
    return json({ error: outcome }, { status: 409 });
  } catch (error) {
    console.error(`[Survey] save failed: ${(error as Error)?.name ?? 'error'}`);
    return json({ error: 'server_error' }, { status: 500 });
  }
};
