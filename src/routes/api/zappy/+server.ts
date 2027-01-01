/**
 * Cheffy API (route kept at /api/zappy for backwards-compatibility — the
 * public feature is "Cheffy"; the internal endpoint name is unchanged so
 * no env vars, analytics, or deployed routes break).
 *
 * Uses the `cheffy-chat` AI feature (default model gpt-4.1-mini; see
 * $lib/server/ai/config.ts) to power Cheffy, Zap Cooking's kitchen
 * companion. Included with any active membership (Cook+, Pro Kitchen, Founders).
 *
 * POST /api/zappy
 *
 * Body:
 * {
 *   prompt: string,
 *   mode?: "prompt" | "chat" | "hungry" | "format",
 *   // Optional prior turns for session multi-turn conversation. Not
 *   // persisted server-side; the client passes the live thread each
 *   // request. Ignored for "format" (single-shot reformatting).
 *   messages?: { role: "user" | "assistant"; content: string }[],
 *   // Optional, beta (PUBLIC_KITCHEN_PROFILE_ENABLED): the saved cooking
 *   // preferences that apply to this message, chosen on the device. Only
 *   // validated numbers / a boolean / a known goal id, and short ingredient
 *   // names in `swaps` (PUBLIC_USUAL_SWAPS_ENABLED) are used; ignored
 *   // for "format" and whenever the flag is off. Never stored or logged.
 *   // `dietaryGoal` is present only with the cook's separate opt-in.
 *   kitchenProfile?: { householdServings?: number; weeknightMaxMinutes?: number; pantryFirst?: true;
 *     dietaryGoal?: { id: "keto"; maxCarbsPerServing?: number }; swaps?: { from: string; to: string }[] }
 * }
 *
 * Returns:
 * {
 *   ok: true,
 *   output: string
 * }
 * or
 * {
 *   ok: false,
 *   error: string
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { finishAfterLeaving } from '$lib/finishAfterLeaving.server';
import { env } from '$env/dynamic/private';
import { env as publicEnv } from '$env/dynamic/public';
import {
  cheffyProfileSystemNote,
  cheffySwapsMessage,
  parseCheffyProfilePayload
} from '$lib/kitchenProfile/cheffy';
import { createAiClient, safeErrorSummary, type AiMessage } from '$lib/server/ai';
import {
  CHEFFY_MEMBER_LIMITS,
  countAiRequest,
  readBoundedBody
} from '$lib/server/ai/rateLimits.server';
import { CHEFFY_TRY_AGAIN_LINE, trimCheffyHistory } from '$lib/cheffy';
// Cheffy's personality and rules live in the shared prompt module (also
// consumed by /api/zappy/note-review) — edit voice there, not here.
import {
  SYSTEM_INSTRUCTION,
  FORMAT_SYSTEM_INSTRUCTION,
  CHEFFY_RECIPE_CONTEXT_SYSTEM_RULE
} from '$lib/cheffyPrompt.server';
import {
  buildRecipeContextUserMessage,
  parseCheffyRecipeContext,
  type SanitizedCheffyRecipeContext
} from '$lib/cheffyRecipeContext';
import { verifyNip98 } from '$lib/nip98.server';
import { checkMembership } from '$lib/membershipApi.server';
import { CHEFFY_TRIAL_LIMIT, CHEFFY_TRIAL_PROMPT_CHARS } from '$lib/cheffyTrial';
import {
  countFreeMessage,
  reserveTrial,
  finishTrial,
  releaseAfterLeaving,
  releaseTrial,
  validTrialRequestId,
  type TrialDatabase
} from '$lib/cheffyTrial.server';

// "Surprise Me" — asks Cheffy for a complete, ready-to-cook recipe so
// the strict format kicks in.
const HUNGRY_PROMPT = `Surprise me with a complete recipe! It could be any cuisine, any meal type — breakfast, lunch, dinner, snack, or dessert. Make it practical, achievable for a home cook, and use ingredients most people have or can easily get. Give me the full recipe to cook.`;

// Bound the raw HTTP body before JSON parsing or NIP-98 hashing.
// 256 KiB comfortably fits a trimmed 12-turn chat + 12,000-char recipe
// (even in 3-byte UTF-8 scripts, ~186 KB max) while blocking oversized loads.
const MAX_ZAPPY_BODY_BYTES = 256 * 1024;

// Free accounts can try three text replies. The signed account, not a
// browser cookie, owns the atomic lifetime quota. Photos/formatting stay paid.
// Free messages are also limited per address and across the site (countFreeMessage).
const EXPERIENCE_MAX_TOKENS = 700;
const MAX_TOKENS = 2048;

/**
 * Taste Test (docs/taste-test.md). On only for exactly 'true'. While it's on, free replies
 * may be as long as members', and a reply that was cut off is refused instead of shown.
 */
const tasteTestOn = () => publicEnv.PUBLIC_TASTE_TEST_ENABLED === 'true';

/** Ask Cheffy about this recipe: off unless PUBLIC_ASK_CHEFFY_RECIPE_ENABLED is exact 'true'. */
const askCheffyRecipeOn = () => publicEnv.PUBLIC_ASK_CHEFFY_RECIPE_ENABLED === 'true';

const reply: RequestHandler = async ({ request, platform, getClientAddress }) => {
  let reservation: { db: TrialDatabase; pubkey: string; requestId: string } | null = null;
  let completed = false;
  let askedAi = false;
  let filtered = false;
  try {
    // AI configured and switched on? (Was: OPENAI_API_KEY present.)
    const ai = createAiClient(platform);
    const unavailable = ai.check('cheffy-chat');
    if (unavailable) {
      return json(
        { ok: false, error: 'Cheffy is temporarily unavailable. Please try again later.' },
        { status: unavailable.category === 'disabled' ? 503 : 500 }
      );
    }

    // Read the body ONCE as bounded bytes: NIP-98 hashes the exact payload,
    // and reading through readBoundedBody rejects oversized requests before
    // buffering, JSON parsing, auth, or rate-limit counting.
    const bodyRead = await readBoundedBody(request, MAX_ZAPPY_BODY_BYTES);
    if (!bodyRead.ok) {
      return json(
        {
          ok: false,
          error:
            bodyRead.reason === 'too-large'
              ? 'Request is too large.'
              : 'Invalid request body'
        },
        { status: 400 }
      );
    }
    const bodyBytes = bodyRead.bytes;

    let body: any;
    try {
      body = JSON.parse(new TextDecoder().decode(bodyBytes));
    } catch {
      return json({ ok: false, error: 'Invalid request body' }, { status: 400 });
    }

    const { prompt, mode = 'prompt' } = body;
    const isExperience = body.experience === true;

    // Every trial belongs to a verified account. Body identity is ignored.
    const verification = await verifyNip98(request, { bodyBytes });
    if (!verification.ok) {
      return json(
        { ok: false, code: 'SIGN_IN_REQUIRED', error: 'Sign in to try Cheffy.' },
        { status: 401 }
      );
    }
    const authPubkey = verification.pubkey;

    // Validate mode. "chat" and "prompt" are aliases for the
    // conversational path; "prompt" is kept for any older callers.
    const supportedModes = ['prompt', 'chat', 'hungry', 'format'];
    if (!supportedModes.includes(mode)) {
      return json({ ok: false, error: 'Invalid mode' }, { status: 400 });
    }

    const isFormatMode = mode === 'format';
    const isHungry = mode === 'hungry';

    // Validate request (hungry supplies its own prompt server-side)
    if (!isHungry && (!prompt || typeof prompt !== 'string')) {
      return json(
        { ok: false, error: isFormatMode ? 'Recipe text is required' : 'Message is required' },
        { status: 400 }
      );
    }

    let experienceGranted = false;
    const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
    const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true' || !API_SECRET) {
      return json(
        { ok: false, error: 'Cheffy access could not be checked. Please try again later.' },
        { status: 503 }
      );
    }
    // The boolean helper treats an outage as false; use the tri-state result
    // so unknown membership cannot consume samples or grant paid access.
    const membership = await checkMembership(authPubkey, API_SECRET);
    if (membership.state === 'unknown') {
      return json(
        { ok: false, error: 'Cheffy access could not be checked. Please try again later.' },
        { status: 503 }
      );
    }
    if (membership.state !== 'active') {
      if (!isExperience || !['chat', 'prompt', 'hungry'].includes(mode)) {
        return json(
          {
            ok: false,
            error: 'Cheffy is available to Cook+ members. Try your free text messages first.'
          },
          { status: 403 }
        );
      }
      if (!validTrialRequestId(body.trialRequestId)) {
        return json({ ok: false, error: 'Refresh and try your message again.' }, { status: 400 });
      }
      experienceGranted = true;
    }

    // Limit prompt length. Experience previews are capped tighter; format
    // mode allows longer input for pasted recipes.
    const maxPromptLength = experienceGranted
      ? CHEFFY_TRIAL_PROMPT_CHARS
      : isFormatMode
        ? 10000
        : 2000;
    if (prompt && prompt.length > maxPromptLength) {
      return json(
        { ok: false, error: `Input is too long (max ${maxPromptLength} characters)` },
        { status: 400 }
      );
    }

    // Sanitize optional conversation history (ignored for format mode).
    // The preview keeps a short window so Cheffy can follow the chat.
    const history = !isFormatMode
      ? trimCheffyHistory(body.messages, { isExperience: experienceGranted })
      : [];

    // Optional attached recipe (Ask Cheffy about this recipe): active only
    // in conversational modes when PUBLIC_ASK_CHEFFY_RECIPE_ENABLED is 'true'.
    // Validated and rejected with 400 BEFORE trial reservation or rate counting.
    let recipeContext: SanitizedCheffyRecipeContext | null = null;
    if (
      !isFormatMode &&
      !isHungry &&
      askCheffyRecipeOn() &&
      body.recipeContext !== undefined &&
      body.recipeContext !== null
    ) {
      const parsedRecipe = parseCheffyRecipeContext(body.recipeContext);
      if (!parsedRecipe.ok) {
        return json(
          {
            ok: false,
            error:
              parsedRecipe.reason === 'too-long'
                ? "This recipe is too long to send. Paste the part you're asking about."
                : 'Invalid recipe context.'
          },
          { status: 400 }
        );
      }
      recipeContext = parsedRecipe.context;
    }

    // Determine the user prompt and system instruction based on mode
    const userPrompt = isHungry
      ? HUNGRY_PROMPT
      : isFormatMode
        ? `Please reformat this recipe:\n\n${prompt}`
        : prompt;
    const systemInstruction = isFormatMode ? FORMAT_SYSTEM_INSTRUCTION : SYSTEM_INSTRUCTION;

    // Cooking preferences beta: a strictly validated, structured note the
    // client attaches only when the cook turned it on. Off with the flag.
    // Same flag the root layout reads (a plain var in wrangler.jsonc).
    let kitchenProfile =
      !isFormatMode && publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED === 'true'
        ? parseCheffyProfilePayload(body.kitchenProfile, {
            swaps: publicEnv.PUBLIC_USUAL_SWAPS_ENABLED === 'true'
          })
        : null;
    // When an attached recipe carries servings on screen, those servings win
    // over saved household servings — never send both.
    if (kitchenProfile && recipeContext?.servings !== undefined) {
      const { householdServings: _dropped, ...rest } = kitchenProfile;
      kitchenProfile = Object.keys(rest).length ? rest : null;
    }
    // The cook's own typed text: passed as data in their role, never as a system message.
    const swapsMessage = kitchenProfile ? cheffySwapsMessage(kitchenProfile) : null;

    // Assemble messages: system + prior turns + attached recipe (untrusted user data) + this turn.
    const messages: AiMessage[] = [
      { role: 'system', content: systemInstruction },
      ...(recipeContext
        ? [{ role: 'system' as const, content: CHEFFY_RECIPE_CONTEXT_SYSTEM_RULE }]
        : []),
      ...(kitchenProfile
        ? [{ role: 'system' as const, content: cheffyProfileSystemNote(kitchenProfile) }]
        : []),
      ...(swapsMessage ? [{ role: 'user' as const, content: swapsMessage }] : []),
      ...history,
      ...(recipeContext
        ? [{ role: 'user' as const, content: buildRecipeContextUserMessage(recipeContext) }]
        : []),
      { role: 'user', content: userPrompt }
    ];

    if (experienceGranted) {
      const db = platform?.env?.SCHEDULER_DB;
      if (!db)
        return json(
          { ok: false, error: 'Free samples are temporarily unavailable. Please try again later.' },
          { status: 503 }
        );
      let result: Awaited<ReturnType<typeof reserveTrial>>;
      try {
        result = await reserveTrial(db, authPubkey, body.trialRequestId);
      } catch {
        return json(
          { ok: false, error: 'Free samples are temporarily unavailable. Please try again later.' },
          { status: 503 }
        );
      }
      if (result === 'exhausted') {
        return json(
          {
            ok: false,
            code: 'CHEFFY_EXPERIENCE_USED',
            error:
              'You have used your three free messages. Join Cook+ to keep cooking with Cheffy.',
            trial: { remaining: 0, limit: CHEFFY_TRIAL_LIMIT }
          },
          { status: 429 }
        );
      }
      if (result !== 'reserved') {
        return json(
          {
            ok: false,
            code: result === 'pending' ? 'TRIAL_REQUEST_IN_PROGRESS' : 'TRIAL_REQUEST_COMPLETED',
            error:
              result === 'pending'
                ? 'That message is still being answered. Please wait before trying again.'
                : 'That message was already answered. Start a new message to continue.'
          },
          { status: 409 }
        );
      }
      reservation = { db, pubkey: authPubkey, requestId: body.trialRequestId };

      // Counted after reserving, so a fourth message or a repeat doesn't use up the
      // address's limit. A refusal gives the sample back (the finally block).
      let ip = '127.0.0.1';
      try {
        ip = getClientAddress();
      } catch {
        // Local dev / missing CF headers.
      }
      const refused = await countFreeMessage(db, ip);
      if (refused === 'unavailable') {
        return json(
          {
            ok: false,
            code: 'TRY_AGAIN',
            error: "Cheffy can't take that on right now. Please try again shortly."
          },
          { status: 503 }
        );
      }
      if (refused) {
        return json(
          {
            ok: false,
            code: 'RATE_LIMITED',
            error:
              refused.scope === 'per-hour'
                ? 'Cheffy is getting a lot of free messages right now. Please try again in an hour.'
                : "Cheffy's free messages are used up for today. Please try again tomorrow.",
            retryAfter: refused.retryAfter
          },
          { status: 429 }
        );
      }
    } else {
      const refused = await countAiRequest(
        platform?.env?.SCHEDULER_DB,
        authPubkey,
        CHEFFY_MEMBER_LIMITS
      );
      if (refused === 'unavailable') {
        return json(
          { ok: false, code: 'TRY_AGAIN', error: CHEFFY_TRY_AGAIN_LINE },
          { status: 503 }
        );
      }
      if (refused) {
        return json(
          {
            ok: false,
            code: 'RATE_LIMITED',
            error: "Cheffy needs a breather — you've hit the message limit for now. Please try again later.",
            retryAfter: refused.retryAfter
          },
          { status: 429, headers: { 'Retry-After': String(refused.retryAfter) } }
        );
      }
    }

    // One provider call (45s feature timeout, no retry). A failure here
    // leaves `completed` false, so the finally block releases any trial
    // reservation — a failed or timed-out reply never spends a sample.
    // `request.signal`: if the client disconnects mid-inference the
    // provider call is aborted and the result is `cancelled`, so the
    // trial reservation is released below, a few times a day. (Fires on Cloudflare
    // because of enable_request_signal; see docs/ai/architecture.md.)
    askedAi = true;
    const result = await ai.generate({
      feature: 'cheffy-chat',
      signal: request.signal,
      messages,
      // Previews stay useful but intentionally lighter than full depth.
      // With Taste Test on they get the full length, so a whole recipe fits.
      maxOutputTokens: experienceGranted && !tasteTestOn() ? EXPERIENCE_MAX_TOKENS : MAX_TOKENS,
      temperature: isFormatMode ? 0.3 : 0.8
    });

    if (!result.ok && result.error.category !== 'empty_response') {
      return json(
        { ok: false, error: 'Cheffy could not finish that one. Please try again.' },
        { status: 500 }
      );
    }

    // Half a recipe must not look finished. `completed` stays false, so a free message
    // isn't counted. No mark (an unknown or missing finish reason) counts as finished.
    if (result.meta.cutOff && tasteTestOn()) {
      filtered = result.meta.cutOff === 'filter';
      return json(
        { ok: false, error: 'Cheffy could not finish that one. Please try again.' },
        { status: 500 }
      );
    }

    const output = result.ok ? result.text : '';

    if (!output.trim()) {
      return json(
        { ok: false, error: 'Cheffy went quiet for a second. Please try again.' },
        { status: 500 }
      );
    }

    // Gone before we could answer: don't spend a sample on a reply nobody
    // receives. `completed` stays false, so `finally` releases it.
    if (request.signal.aborted) {
      return json({ ok: false, error: 'Request cancelled.' }, { status: 499 });
    }

    let trial: { remaining: number; limit: number } | undefined;
    if (reservation) {
      const remaining = await finishTrial(
        reservation.db,
        reservation.pubkey,
        reservation.requestId
      );
      completed = true;
      trial = { remaining, limit: CHEFFY_TRIAL_LIMIT };
    }
    return json(
      { ok: true, output: output.trim(), ...(trial ? { trial } : {}) },
      { headers: { 'cache-control': 'private, no-store' } }
    );
  } catch (error: any) {
    console.error('[Cheffy] Error:', safeErrorSummary(error));
    return json(
      { ok: false, error: 'Cheffy could not finish that one. Please try again.' },
      { status: 500 }
    );
  } finally {
    if (reservation && !completed) {
      try {
        const { db, pubkey, requestId } = reservation;
        // Our length limit cuts a reply off through no fault of the cook, so that's always given
        // back. What they asked for can set off the filter every time, so that has a daily limit.
        if (askedAi && (request.signal.aborted || filtered))
          await releaseAfterLeaving(db, pubkey, requestId);
        else await releaseTrial(db, pubkey, requestId);
      } catch {
        console.error('[Cheffy] Could not release a failed trial reservation');
      }
    }
  }
};

export const POST = finishAfterLeaving(reply);
