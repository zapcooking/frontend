/**
 * POST /api/extract-recipe — authenticated recipe import.
 *
 * Accepts image (vision), text, or URL input and returns a normalized
 * recipe via `parseRecipe`. Gating rules changed in the free-URL-import
 * rollout:
 *
 *   - type: 'url'          — free for everyone (anon + members). The
 *                            anon-hero entry point lives at the sibling
 *                            `/api/extract-recipe/public` endpoint, which
 *                            is stricter (URL only, per-IP cap, no
 *                            pubkey field). This endpoint also accepts
 *                            URL for logged-in callers as a convenience
 *                            so the souschef page doesn't need a split.
 *                            The same per-IP rate limit applies so this
 *                            endpoint can't be used as a quieter bypass
 *                            of /public's cap.
 *   - type: 'image'|'text' — requires active membership (any tier).
 *                            Identity is proven via NIP-98 HTTP Auth
 *                            (kind-27235 Authorization header); a
 *                            missing or invalid header is always 401.
 *                            The legacy body-pubkey fallback
 *                            (EXTRACT_LEGACY_AUTH) has been removed —
 *                            a pubkey is public information and proved
 *                            nothing.
 *
 * The "pubkey optional" part: for URL imports `pubkey` is no longer
 * required in the request body. The field is still accepted so existing
 * callers (souschef page) don't need a simultaneous change, but it is
 * ignored — identity comes solely from the NIP-98 signature.
 *
 * Response shape is unchanged from prior versions.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import {
  parseRecipe,
  MAX_TEXT_INPUT_CHARS,
  MAX_URL_CHARS,
  type ParseInput
} from '$lib/parseRecipe.server';
import { EXTRACT_ERROR_FALLBACK } from '$lib/extractErrors';
import { verifyNip98 } from '$lib/nip98.server';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import {
  EXTRACT_MEMBER_LIMITS,
  EXTRACT_URL_LIMITS,
  countAiRequest,
  isMembershipFlagEnabled,
  readBoundedBody
} from '$lib/server/ai/rateLimits.server';

// Image cap matches ~20 MB base64 so released mobile and web clients stay compatible.
const MAX_IMAGE_DATA_CHARS = 28_000_000;
const MAX_EXTRACT_BODY_BYTES = 29 * 1024 * 1024;

export const POST: RequestHandler = async ({ request, getClientAddress, platform }) => {
  try {
    const ai = createAiClient(platform);
    const unavailable = ai.check('recipe-extract');
    if (unavailable) {
      console.error(`[Extract Recipe] AI unavailable (${unavailable.category})`);
      return json(
        { success: false, error: EXTRACT_ERROR_FALLBACK.INTERNAL, code: 'INTERNAL' },
        { status: unavailable.category === 'disabled' ? 503 : 500 }
      );
    }

    const bodyRead = await readBoundedBody(request, MAX_EXTRACT_BODY_BYTES);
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
    const bodyBytes = bodyRead.bytes;

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
    } catch {
      return json(
        { success: false, error: 'Invalid JSON body', code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    const { type, imageData, url, textData } = body ?? {};

    if (type !== 'image' && type !== 'url' && type !== 'text') {
      return json(
        {
          success: false,
          error: 'Invalid type. Must be "image", "url", or "text"',
          code: 'INVALID_REQUEST'
        },
        { status: 400 }
      );
    }

    // Gate — image/text remain premium, URL is free for everyone.
    let authPubkey: string | null = null;
    if (type === 'image' || type === 'text') {
      if (request.headers.get('Authorization')) {
        const verification = await verifyNip98(request, { bodyBytes });
        if (!verification.ok) {
          return json(
            { success: false, error: 'Authentication required for AI recipe extraction' },
            { status: 401 }
          );
        }
        authPubkey = verification.pubkey;
      } else {
        // No Authorization header at all → always 401. The legacy
        // body-pubkey fallback (EXTRACT_LEGACY_AUTH) is gone: a pubkey
        // is public information, so it authenticated nothing.
        return json(
          { success: false, error: 'Authentication required for AI recipe extraction' },
          { status: 401 }
        );
      }

      const membershipOn = isMembershipFlagEnabled(platform);
      if (!membershipOn) {
        if (!import.meta.env.DEV) {
          console.error('[Extract Recipe] MEMBERSHIP_ENABLED is not true');
          return json(
            {
              success: false,
              error: EXTRACT_ERROR_FALLBACK.AI_UNAVAILABLE,
              code: 'AI_UNAVAILABLE'
            },
            { status: 503 }
          );
        }
      } else {
        const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
        if (!API_SECRET) {
          console.error('[Extract Recipe] MEMBERSHIP_ENABLED=true without RELAY_API_SECRET');
          return json(
            {
              success: false,
              error: EXTRACT_ERROR_FALLBACK.AI_UNAVAILABLE,
              code: 'AI_UNAVAILABLE'
            },
            { status: 503 }
          );
        }
        const { checkMembership } = await import('$lib/membershipApi.server');
        const membership = await checkMembership(authPubkey, API_SECRET);
        if (membership.state === 'unknown') {
          console.error('[Extract Recipe] Membership check unavailable');
          return json(
            {
              success: false,
              error: EXTRACT_ERROR_FALLBACK.AI_UNAVAILABLE,
              code: 'AI_UNAVAILABLE'
            },
            { status: 503 }
          );
        }
        if (membership.state !== 'active') {
          return json(
            { success: false, error: 'Premium membership required for AI recipe extraction' },
            { status: 403 }
          );
        }
      }
    }

    let input: ParseInput;
    if (type === 'image') {
      if (typeof imageData !== 'string' || imageData.length === 0) {
        return json(
          {
            success: false,
            error: 'Image data is required for image extraction',
            code: 'INVALID_REQUEST'
          },
          { status: 400 }
        );
      }
      if (imageData.length > MAX_IMAGE_DATA_CHARS) {
        return json(
          {
            success: false,
            error: 'Image is too large. Please use an image under 20MB.',
            code: 'INVALID_REQUEST'
          },
          { status: 400 }
        );
      }
      input = { type: 'image', imageData };
    } else if (type === 'url') {
      if (typeof url !== 'string' || url.trim().length === 0) {
        return json(
          {
            success: false,
            error: 'URL is required for URL extraction',
            code: 'INVALID_REQUEST'
          },
          { status: 400 }
        );
      }
      if (url.length > MAX_URL_CHARS) {
        return json(
          { success: false, error: 'URL is too long', code: 'INVALID_URL' },
          { status: 400 }
        );
      }

      // Per-IP + site-wide daily cap shared with /api/extract-recipe/public.
      let ip = '127.0.0.1';
      try {
        ip = getClientAddress();
      } catch {
        // Local dev / missing CF headers.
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

      input = { type: 'url', url };
    } else {
      if (typeof textData !== 'string' || textData.trim().length === 0) {
        return json(
          { success: false, error: 'Recipe text is required', code: 'INVALID_REQUEST' },
          { status: 400 }
        );
      }
      if (textData.trim().length > MAX_TEXT_INPUT_CHARS) {
        return json(
          {
            success: false,
            error: EXTRACT_ERROR_FALLBACK.TEXT_TOO_LONG,
            code: 'TEXT_TOO_LONG'
          },
          { status: 400 }
        );
      }
      input = { type: 'text', textData };
    }

    if (type === 'image' || type === 'text') {
      const refused = await countAiRequest(
        platform?.env?.SCHEDULER_DB,
        authPubkey ?? 'dev',
        EXTRACT_MEMBER_LIMITS
      );
      if (refused === 'unavailable') {
        return json(
          { success: false, error: EXTRACT_ERROR_FALLBACK.AI_UNAVAILABLE, code: 'AI_UNAVAILABLE' },
          { status: 503 }
        );
      }
      if (refused) {
        return json(
          {
            success: false,
            code: 'RATE_LIMITED',
            error: 'You have reached the recipe import limit for now. Please try again later.',
            retryAfter: refused.retryAfter
          },
          { status: 429, headers: { 'Retry-After': String(refused.retryAfter) } }
        );
      }
    }

    const result = await parseRecipe(ai, input);
    if (!result.ok) {
      return json(
        { success: false, error: result.error, code: result.code },
        { status: result.status }
      );
    }

    return json({ success: true, recipe: result.recipe });
  } catch (err) {
    // Full detail stays server-side; the client never sees a raw
    // exception message.
    console.error('[Extract Recipe] Error:', safeErrorSummary(err));
    return json(
      { success: false, error: EXTRACT_ERROR_FALLBACK.INTERNAL, code: 'INTERNAL' },
      { status: 500 }
    );
  }
};
