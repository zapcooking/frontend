/**
 * Cheffy Note Photo Review API.
 *
 * A Pro Kitchen member points Cheffy at a photo in a kind-1 feed note;
 * Cheffy drafts either a contextual reply-comment or, for food photos,
 * a reverse-engineered recipe. The draft is ONLY a draft — the member edits and
 * signs the eventual reply themselves (client-side, via postComment).
 * Nothing this endpoint returns is ever published automatically.
 *
 * POST /api/zappy/note-review
 * Requires NIP-98 HTTP auth (kind-27235 Authorization header with
 * body-hash payload binding — same pattern as /api/extract-recipe).
 * No legacy body-pubkey fallback: this endpoint has no pre-NIP-98 callers.
 *
 * Body:
 * {
 *   imageUrl: string,          // https image URL from the note (the AI provider fetches it — we never do)
 *   mode: "comment" | "recipe",
 *   noteText?: string,         // note content for context; untrusted, capped
 *   noteId?: string            // event id hex; accepted, no longer logged (Phase 1 privacy)
 * }
 * (A stale `experience: true` field from pre-Phase-5 clients is
 * silently ignored — the preview system was removed for this endpoint.)
 *
 * Returns:
 *   { ok: true, output: string, mode: string, creditsRemaining?: number }
 *   (creditsRemaining only when a purchased credit was spent)
 *   { ok: false, error: string, code?: "NOT_MEMBER" |
 *     "MEMBERSHIP_UNAVAILABLE" | "RATE_LIMITED" | "NOT_FOOD" | "IMAGE_UNREADABLE" }
 *
 * Access (Phase 5): members draft free; non-members spend purchased
 * 21-sat credits (held for the draft, used up only on success — an
 * unreadable photo, a draft that was cut off, or an API failure never
 * consumes a paid credit).
 * Zero credits → 403 NOT_MEMBER, which the client renders as the
 * membership-or-sats payment card.
 *
 * DELIBERATE DEVIATION (decision D5, 2026-07): this endpoint fails
 * CLOSED when the membership service is unreachable (503
 * MEMBERSHIP_UNAVAILABLE), unlike /api/zappy, /api/zappy/scan, and
 * /api/extract-recipe, which all fail open. New endpoint, no legacy
 * callers to strand, and vision calls cost money. Revisiting fail-open
 * consistency across all four endpoints is tracked in
 * https://github.com/zapcooking/frontend/issues/512.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { finishAfterLeaving } from '$lib/finishAfterLeaving.server';
import { verifyNip98 } from '$lib/nip98.server';
import { countRequest } from '$lib/rateCounter.server';
import { CHEFFY_TRY_AGAIN_LINE } from '$lib/cheffy';
import { isImageUrl } from '$lib/imageUrls';
import {
  getCreditBalance,
  holdCredit,
  releaseCredit,
  useCredit,
  type HeldCredit
} from '$lib/noteReviewCredits.server';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import { isMembershipFlagEnabled } from '$lib/server/ai/rateLimits.server';
import {
  NOTE_REVIEW_COMMENT_INSTRUCTION,
  NOTE_REVIEW_RECIPE_INSTRUCTION,
  NOT_FOOD_PREFIX,
  buildNoteReviewUserText,
  stripMarkdownForNoteDraft
} from '$lib/cheffyPrompt.server';

// The note author's text is context, not a prompt — cap it hard.
const NOTE_TEXT_MAX_CHARS = 1000;
const IMAGE_URL_MAX_CHARS = 2048;

// Per-pubkey budget (NIP-98 gives us a verified identity, so the key is
// the pubkey — not the caller's IP). Mirrors the extract-recipe caps.
// Regenerates share the same budget.
const PER_HOUR = 8;
const PER_DAY = 30;

// Draft size caps: a reply-comment is a few sentences; a recipe needs
// room for the full structured format.
const COMMENT_MAX_TOKENS = 600;
const RECIPE_MAX_TOKENS = 1200;

const NO_CREDIT = {
  ok: false,
  code: 'NOT_MEMBER',
  error: 'Cheffy photo review is available to Cook+ members — or 21 sats a draft.'
};

const draft: RequestHandler = async ({ request, platform }) => {
  const db = platform?.env?.SCHEDULER_DB;
  // Held while the draft is being made. Given back at the end unless it was used.
  let credit: HeldCredit | null = null;
  try {
    const ai = createAiClient(platform);
    const unavailable = ai.check('note-review');
    if (unavailable) {
      return json(
        { ok: false, error: 'OpenAI API key not configured' },
        { status: unavailable.category === 'disabled' ? 503 : 500 }
      );
    }

    // Read the body ONCE as raw bytes — the same bytes feed the NIP-98
    // payload-hash check and the JSON parse (extract-recipe pattern).
    let bodyBytes: Uint8Array;
    try {
      bodyBytes = new Uint8Array(await request.arrayBuffer());
    } catch {
      return json({ ok: false, error: 'Invalid request body' }, { status: 400 });
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
    }

    // `noteId` is still accepted from older clients but deliberately
    // unused: it used to be logged next to failures, which tied a
    // member's activity to a specific note.
    const { imageUrl, mode, noteText } = body ?? {};

    if (mode !== 'comment' && mode !== 'recipe') {
      return json(
        { ok: false, error: 'Invalid mode. Must be "comment" or "recipe"' },
        { status: 400 }
      );
    }

    // Image URL validation. OpenAI fetches the image, never our infra,
    // so this is not an SSRF guard — it keeps the endpoint from being a
    // free relay for arbitrary-URL prompts and fails fast on obvious
    // non-images.
    if (typeof imageUrl !== 'string' || imageUrl.length === 0) {
      return json({ ok: false, error: 'imageUrl is required' }, { status: 400 });
    }
    if (imageUrl.length > IMAGE_URL_MAX_CHARS) {
      return json({ ok: false, error: 'imageUrl is too long' }, { status: 400 });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(imageUrl);
    } catch {
      return json({ ok: false, error: 'imageUrl is not a valid URL' }, { status: 400 });
    }
    if (parsedUrl.protocol !== 'https:') {
      return json({ ok: false, error: 'imageUrl must be https' }, { status: 400 });
    }
    if (!isImageUrl(imageUrl)) {
      return json({ ok: false, error: 'imageUrl does not look like an image' }, { status: 400 });
    }

    // Untrusted note context: trim + hard cap. Never an error — a long
    // note just loses its tail.
    const contextText =
      typeof noteText === 'string' ? noteText.trim().slice(0, NOTE_TEXT_MAX_CHARS) : undefined;

    // NIP-98: proves key control and binds the header to this exact
    // body. Uniform 401 regardless of failure reason (no info leak);
    // the reason is logged for greppable diagnostics.
    const verification = await verifyNip98(request, { bodyBytes });
    if (!verification.ok) {
      console.warn(`[Note Review] NIP-98 rejected (${verification.reason})`);
      return json({ ok: false, error: 'Authentication required' }, { status: 401 });
    }
    const authPubkey = verification.pubkey;

    // Membership gate (any active membership) with the non-member credit path.
    // FAILS CLOSED on membership-service problems — see header comment
    // and issue #512 before "fixing" this to match the other endpoints.
    let needsCredit = false;
    const membershipOn = isMembershipFlagEnabled(platform);
    if (!membershipOn) {
      if (!import.meta.env.DEV) {
        console.error('[Note Review] MEMBERSHIP_ENABLED is not true');
        return json(
          {
            ok: false,
            code: 'MEMBERSHIP_UNAVAILABLE',
            error: "Cheffy can't check your membership right now. Please try again shortly."
          },
          { status: 503 }
        );
      }
    } else {
      const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
      let isMember = false;
      if (!API_SECRET) {
        // Gating on but no secret is a deploy misconfiguration; treat it
        // like an outage rather than silently waving callers through.
        console.error('[Note Review] MEMBERSHIP_ENABLED without RELAY_API_SECRET');
        return json(
          {
            ok: false,
            code: 'MEMBERSHIP_UNAVAILABLE',
            error: "Cheffy can't check your membership right now. Please try again shortly."
          },
          { status: 503 }
        );
      }
      try {
        const { hasActiveMembership } = await import('$lib/membershipApi.server');
        isMember = await hasActiveMembership(authPubkey, API_SECRET);
      } catch (err) {
        console.error('[Note Review] Membership check failed (failing closed):', safeErrorSummary(err));
        return json(
          {
            ok: false,
            code: 'MEMBERSHIP_UNAVAILABLE',
            error: "Cheffy can't check your membership right now. Please try again shortly."
          },
          { status: 503 }
        );
      }

      if (!isMember) {
        // Only checked here, so someone without a credit doesn't use up the
        // limit below. It's held just before the AI call.
        try {
          if ((await getCreditBalance(db, platform?.env?.GATED_CONTENT, authPubkey)) <= 0) {
            return json(NO_CREDIT, { status: 403 });
          }
        } catch (err) {
          console.error('[Note Review] Could not read credits:', safeErrorSummary(err));
          return json(
            { ok: false, code: 'TRY_AGAIN', error: CHEFFY_TRY_AGAIN_LINE },
            { status: 503 }
          );
        }
        needsCredit = true;
      }
    }

    // Counted per verified pubkey, a better identity than an IP address.
    // It's stored as a hash, like an address would be.
    const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
      ip: authPubkey,
      scope: 'note-review',
      perHour: PER_HOUR,
      perDay: PER_DAY
    });
    if (refused === 'unavailable') {
      return json({ ok: false, code: 'TRY_AGAIN', error: CHEFFY_TRY_AGAIN_LINE }, { status: 503 });
    }
    if (refused) {
      return json(
        {
          ok: false,
          code: 'RATE_LIMITED',
          error: "Cheffy needs a breather — you've hit the photo-review limit for now.",
          retryAfter: refused.retryAfter
        },
        { status: 429 }
      );
    }

    if (needsCredit) {
      try {
        credit = await holdCredit(db, authPubkey);
      } catch (err) {
        console.error('[Note Review] Could not hold a credit:', safeErrorSummary(err));
        return json({ ok: false, code: 'TRY_AGAIN', error: CHEFFY_TRY_AGAIN_LINE }, { status: 503 });
      }
      // Another draft got the last one since the check above.
      if (!credit) return json(NO_CREDIT, { status: 403 });
    }

    const isComment = mode === 'comment';
    // `request.signal`: a disconnect mid-inference aborts the provider
    // call and comes back `cancelled`, which never reaches useCredit.
    const result = await ai.generate({
      feature: 'note-review',
      signal: request.signal,
      messages: [
        {
          role: 'system',
          content: isComment ? NOTE_REVIEW_COMMENT_INSTRUCTION : NOTE_REVIEW_RECIPE_INSTRUCTION
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: buildNoteReviewUserText(contextText, mode) },
            {
              type: 'image',
              url: imageUrl,
              // Scanner precedent: cheaper, plenty for a feed photo.
              // First quality knob if recipe-mode drafts feel
              // underspecified: raise detail before touching prompts
              // or token caps.
              detail: 'low'
            }
          ]
        }
      ],
      maxOutputTokens: isComment ? COMMENT_MAX_TOKENS : RECIPE_MAX_TOKENS,
      // Comments want personality; recipes want structural discipline.
      temperature: isComment ? 0.8 : 0.4
    });

    if (!result.ok && result.error.category !== 'empty_response') {
      // The provider couldn't fetch or decode the image (dead link,
      // hotlink-blocked host, not actually an image). Typed so the client
      // can render Cheffy's "couldn't get a good look" dead-end. Neither
      // the URL nor the provider's message is logged.
      if (result.error.category === 'image_unreadable') {
        console.warn('[Note Review] Image unreadable');
        return json(
          {
            ok: false,
            code: 'IMAGE_UNREADABLE',
            error: "Cheffy couldn't get a good look at that photo. The link may be broken."
          },
          { status: 422 }
        );
      }
      return json(
        { ok: false, error: 'Cheffy could not finish that one. Please try again.' },
        { status: 500 }
      );
    }

    // The provider stopped before the draft was finished. Half a draft isn't
    // shown or charged for: the held credit is given back below. Retries are
    // bounded by the limit above. A reply with no known reason has no mark
    // and counts as finished.
    if (result.ok && result.meta.cutOff) {
      return json(
        { ok: false, error: 'Cheffy could not finish that one. Please try again.' },
        { status: 500 }
      );
    }

    const output = result.ok ? result.text : '';

    // Both modes publish as a plain-text feed reply, so markdown the
    // model reached for anyway is stripped here — the prompt asks, this
    // guarantees. Runs BEFORE the NOT_FOOD check so a bolded sentinel
    // (`**NOT_FOOD:** …`) is still detected as the dead-end it is, and
    // before the empty check so a completion that is only the markers
    // this strip removes (e.g. `## `) is treated as the non-draft it
    // is. Other markup (backticks, unpaired `**`) is left alone and
    // would still be a non-empty draft. Scoped to this endpoint: chat
    // keeps markdown.
    let trimmed = output ? stripMarkdownForNoteDraft(output) : '';
    if (!trimmed) {
      return json(
        { ok: false, error: 'Cheffy went quiet for a second. Please try again.' },
        { status: 500 }
      );
    }

    // Recipe mode is food-only. Comment mode is universal, so if the model
    // emits the legacy sentinel anyway, keep its useful description as the
    // editable draft instead of rejecting a valid non-food photo.
    if (trimmed.startsWith(NOT_FOOD_PREFIX)) {
      const line = trimmed.slice(NOT_FOOD_PREFIX.length).trim();
      if (mode === 'recipe') {
        return json(
          {
            ok: false,
            code: 'NOT_FOOD',
            error: line || "That doesn't look like food to Cheffy — try a photo of a dish."
          },
          { status: 422 }
        );
      }
      trimmed = line || 'That photo definitely caught my eye.';
    }

    // Use up the held credit only on a successful draft — NOT_FOOD,
    // IMAGE_UNREADABLE, cut-off drafts and API failures all return before
    // this line.
    // The member disconnected after the draft was generated: nobody will
    // see it, so nobody pays for it.
    if (request.signal.aborted) {
      return json({ ok: false, error: 'Request cancelled.' }, { status: 499 });
    }

    let creditsRemaining: number | undefined;
    if (credit) {
      try {
        await useCredit(db, credit);
        credit = null;
        creditsRemaining = await getCreditBalance(db, platform?.env?.GATED_CONTENT, authPubkey);
      } catch (err) {
        // Fail open: the draft exists and the AI call is already
        // paid for — an uncharged draft beats a 500 that drops it.
        console.error('[Note Review] Could not use up the credit:', safeErrorSummary(err));
      }
    }

    // creditsRemaining is additive (credit-spending requests only) —
    // the client surfaces the remaining paid-draft balance.
    return json({
      ok: true,
      output: trimmed,
      mode,
      ...(needsCredit ? { creditsRemaining } : {})
    });
  } catch (error: any) {
    console.error('[Note Review] Error:', safeErrorSummary(error));
    return json(
      { ok: false, error: error.message || 'An unexpected error occurred' },
      { status: 500 }
    );
  } finally {
    if (credit) {
      // If this fails, the credit is free again when the hold runs out.
      await releaseCredit(db, credit).catch((err) =>
        console.error('[Note Review] Could not give the credit back:', safeErrorSummary(err))
      );
    }
  }
};

export const POST = finishAfterLeaving(draft);
