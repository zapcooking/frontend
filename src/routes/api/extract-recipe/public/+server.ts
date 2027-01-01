/**
 * POST /api/extract-recipe/public — anon-allowed URL-only recipe import.
 *
 * Powers the free AI-import hero on the landing page. Accepts a single
 * URL, runs it through the shared `parseRecipe` pipeline, and returns a
 * normalized recipe. No membership check, no pubkey required — the
 * server gate that `/api/extract-recipe` enforces for image/text is
 * deliberately absent here. See the sibling endpoint's docstring for
 * the full gating story.
 *
 * Defenses:
 *   - URL-only: rejects any non-`url` type so the public surface can't
 *     be abused for vision/text extraction.
 *   - SSRF/size cap: enforced inside `parseRecipe` (http(s) only, private
 *     IP ranges blocked, 5 MB response cap).
 *   - Per-IP rate limit: 8/hour, 30/day, counted in `SCHEDULER_DB`
 *     ($lib/rateCounter.server) with the `extract-url` scope. Trivially bypassable IP rotation is accepted
 *     — this is a cost-cap, not an abuse shield.
 *
 * Request body:
 *   { url: string }
 *
 * Response:
 *   200 { success: true, recipe: NormalizedRecipe }
 *   400 { success: false, error: string, code: ExtractErrorCode }
 *   429 { error: 'rate_limited', retryAfter, scope }
 *   500 { success: false, error: string, code: ExtractErrorCode }
 *   503 same shape: AI is switched off, or the request could not be counted
 *
 * `code` is additive — statuses are frozen (mobile clients branch on the
 * numeric status; see $lib/extractErrors).
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { parseRecipe, MAX_URL_CHARS } from '$lib/parseRecipe.server';
import { EXTRACT_ERROR_FALLBACK } from '$lib/extractErrors';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import {
  EXTRACT_URL_LIMITS,
  countAiRequest,
  readBoundedBody
} from '$lib/server/ai/rateLimits.server';

const MAX_PUBLIC_EXTRACT_BODY_BYTES = 64 * 1024;

export const POST: RequestHandler = async ({ request, getClientAddress, platform }) => {
  try {
    const ai = createAiClient(platform);
    const unavailable = ai.check('recipe-extract');
    if (unavailable) {
      console.error(`[extract-recipe.public] AI unavailable (${unavailable.category})`);
      return json(
        { success: false, error: EXTRACT_ERROR_FALLBACK.INTERNAL, code: 'INTERNAL' },
        { status: unavailable.category === 'disabled' ? 503 : 500 }
      );
    }

    const bodyRead = await readBoundedBody(request, MAX_PUBLIC_EXTRACT_BODY_BYTES);
    if (!bodyRead.ok) {
      return json(
        {
          success: false,
          error:
            bodyRead.reason === 'too-large' ? 'Request body is too large' : 'Invalid request body',
          code: 'INVALID_REQUEST'
        },
        { status: 400 }
      );
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(new TextDecoder().decode(bodyRead.bytes)) as Record<string, unknown>;
    } catch {
      return json(
        { success: false, error: 'Invalid JSON body', code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    const { url } = body ?? {};
    if (typeof url !== 'string' || url.trim().length === 0) {
      return json(
        { success: false, error: 'URL is required', code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }
    if (url.length > MAX_URL_CHARS) {
      return json({ success: false, error: 'URL is too long', code: 'INVALID_URL' }, { status: 400 });
    }

    // Per-IP + site-wide daily cap. Each import costs money and this is open to anyone, so
    // if it can't be counted it isn't done.
    let ip = '127.0.0.1';
    try {
      ip = getClientAddress();
    } catch {
      // Local dev / missing CF headers. Use loopback sentinel.
    }
    const refused = await countAiRequest(platform?.env?.SCHEDULER_DB, ip, EXTRACT_URL_LIMITS);
    if (refused === 'unavailable') {
      return json(
        { success: false, error: EXTRACT_ERROR_FALLBACK.AI_UNAVAILABLE, code: 'AI_UNAVAILABLE' },
        { status: 503 }
      );
    }
    if (refused) {
      return json(refused, {
        status: 429,
        headers: { 'Retry-After': String(refused.retryAfter) }
      });
    }

    const result = await parseRecipe(ai, { type: 'url', url });
    if (!result.ok) {
      return json(
        { success: false, error: result.error, code: result.code },
        { status: result.status }
      );
    }

    // Phase 1 privacy: no per-success log. The old line paired an IP
    // hash with the imported site's hostname — a pseudonymous per-user
    // trail. The client's `[ai]` line already counts successes.

    return json({ success: true, recipe: result.recipe });
  } catch (err) {
    // Full detail stays server-side; the client never sees a raw
    // exception message.
    console.error('[extract-recipe.public] error:', safeErrorSummary(err));
    return json(
      { success: false, error: EXTRACT_ERROR_FALLBACK.INTERNAL, code: 'INTERNAL' },
      { status: 500 }
    );
  }
};
