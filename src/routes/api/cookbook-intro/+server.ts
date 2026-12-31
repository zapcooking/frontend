/**
 * POST /api/cookbook-intro — Pro-gated AI helper that polishes a Recipe
 * Pack description into a short cookbook-style introduction.
 *
 * Auth: NIP-98. The caller's pubkey comes from the verified auth event,
 * NOT from the body — see the note at the verification call below.
 *
 * Body:
 *   {
 *     packTitle: string,
 *     packDescription?: string,
 *     creatorName?: string,
 *     recipeCount: number,
 *     recipeTitles?: string[] // first ~10, used as light context only
 *   }
 *
 * Returns: { success: true, introduction: string } | { success: false, error }
 *
 * Membership gating: matches the image/text path in
 * /api/extract-recipe — Pro Kitchen + Founders are the intended
 * audience but we use the same `hasActiveMembership` check (any
 * active tier) since that's the established server-side primitive.
 * The client-side check on the modal only opens this for Pro/Founders,
 * so anyone reaching this endpoint with cook_plus is either bypassing
 * the UI or has a stale tier — fail-closed on the modal side keeps
 * the UX clean either way.
 *
 * AI is treated as best-effort polish: the caller falls back to the
 * raw description on any failure here. Rules:
 *   - Don't invent facts about recipes.
 *   - Don't change recipe content.
 *   - Keep it short (≈80-130 words).
 *   - Plain text. No markdown headers. No emojis.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { verifyNip98 } from '$lib/nip98.server';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import {
	COOKBOOK_INTRO_LIMITS,
	countAiRequest,
	isMembershipFlagEnabled,
	readBoundedBody
} from '$lib/server/ai/rateLimits.server';

const MAX_INTRO_TOKENS = 220;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const MAX_COOKBOOK_BODY_BYTES = 64 * 1024;
const MAX_PACK_TITLE_CHARS = 200;
const MAX_CREATOR_NAME_CHARS = 120;
const MAX_PACK_DESCRIPTION_CHARS = 2000;
const MAX_RECIPE_TITLES = 10;
const MAX_RECIPE_TITLE_CHARS = 200;

export const POST: RequestHandler = async ({ request, platform }) => {
	const ai = createAiClient(platform);
	const unavailable = ai.check('cookbook-intro');
	if (unavailable) {
		return json(
			{ success: false, error: 'OpenAI API key not configured' },
			{ status: unavailable.category === 'disabled' ? 503 : 500 }
		);
	}

	// Body read ONCE as bytes: NIP-98 binds the signature to this exact
	// payload, and request.json() would consume the stream first.
	const bodyRead = await readBoundedBody(request, MAX_COOKBOOK_BODY_BYTES);
	if (!bodyRead.ok) {
		return json(
			{
				success: false,
				error:
					bodyRead.reason === 'too-large' ? 'Request body is too large' : 'Invalid request body'
			},
			{ status: 400 }
		);
	}
	const bodyBytes = bodyRead.bytes;

	let body: Record<string, unknown>;
	try {
		body = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
	} catch {
		return json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
	}

	const verification = await verifyNip98(request, { bodyBytes });
	if (!verification.ok) {
		console.warn(`[cookbook-intro] NIP-98 rejected (${verification.reason})`);
		return json({ success: false, error: 'Authentication required' }, { status: 401 });
	}
	const pubkey = verification.pubkey;
	const packTitle =
		typeof body.packTitle === 'string'
			? body.packTitle.trim().slice(0, MAX_PACK_TITLE_CHARS)
			: '';
	const packDescription =
		typeof body.packDescription === 'string'
			? body.packDescription.trim().slice(0, MAX_PACK_DESCRIPTION_CHARS)
			: '';
	const creatorName =
		typeof body.creatorName === 'string'
			? body.creatorName.trim().slice(0, MAX_CREATOR_NAME_CHARS)
			: '';
	const recipeCount = Number(body.recipeCount) || 0;
	const recipeTitles = Array.isArray(body.recipeTitles)
		? body.recipeTitles
				.filter((t): t is string => typeof t === 'string')
				.slice(0, MAX_RECIPE_TITLES)
				.map((t) => t.slice(0, MAX_RECIPE_TITLE_CHARS))
		: [];

	// verifyNip98 returns the pubkey from a validated event, so the shape
	// check is belt-and-braces rather than input validation.
	if (!HEX64_RE.test(pubkey)) {
		return json({ success: false, error: 'Authentication required' }, { status: 401 });
	}
	if (!packTitle) {
		return json({ success: false, error: 'packTitle is required' }, { status: 400 });
	}

	// Membership gate — fail closed when membership checking is unavailable.
	const membershipOn = isMembershipFlagEnabled(platform);
	if (!membershipOn) {
		if (!import.meta.env.DEV) {
			console.error('[cookbook-intro] MEMBERSHIP_ENABLED is not true');
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Membership service not configured'
				},
				{ status: 503 }
			);
		}
	} else {
		const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
		if (!API_SECRET) {
			console.error(
				'[cookbook-intro] MEMBERSHIP_ENABLED=true but RELAY_API_SECRET is not configured'
			);
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Membership service not configured'
				},
				{ status: 503 }
			);
		}
		const { checkMembership } = await import('$lib/membershipApi.server');
		const membership = await checkMembership(pubkey, API_SECRET);
		if (membership.state === 'unknown') {
			console.error('[cookbook-intro] membership check unavailable');
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Unable to verify membership right now. Please try again shortly.'
				},
				{ status: 503 }
			);
		}
		if (membership.state !== 'active') {
			return json(
				{ success: false, error: 'Pro Kitchen membership required' },
				{ status: 403 }
			);
		}
	}

	const limited = await countAiRequest(
		(platform?.env as any)?.SCHEDULER_DB,
		pubkey,
		COOKBOOK_INTRO_LIMITS
	);
	if (limited === 'unavailable') {
		return json(
			{
				success: false,
				code: 'TRY_AGAIN',
				error: 'Cookbook intro is temporarily unavailable. Please try again shortly.'
			},
			{ status: 503 }
		);
	}
	if (limited) {
		return json(
			{
				success: false,
				code: 'RATE_LIMITED',
				error: 'You have reached the cookbook intro limit for now. Please try again later.',
				retryAfter: limited.retryAfter
			},
			{ status: 429, headers: { 'Retry-After': String(limited.retryAfter) } }
		);
	}

	const userMsg = [
		`Pack title: ${packTitle}`,
		creatorName ? `Curated by: ${creatorName}` : '',
		packDescription ? `Existing description (use as the basis):\n${packDescription}` : '',
		`Recipe count: ${recipeCount}`,
		recipeTitles.length ? `Recipe titles: ${recipeTitles.join(' · ')}` : ''
	]
		.filter(Boolean)
		.join('\n\n');

	try {
		const result = await ai.generate({
			feature: 'cookbook-intro',
			temperature: 0.6,
			maxOutputTokens: MAX_INTRO_TOKENS,
			messages: [
				{
					role: 'system',
					content: [
						'You write short, warm, cookbook-style introductions for personal recipe collections.',
						'Rules:',
						'- Tone: warm, humble, natural. Not marketing copy.',
						'- ≈80-130 words, two short paragraphs.',
						'- Plain text only. No markdown headers. No emojis. No exclamation marks.',
						"- Use the existing description as the basis when one is provided — don't override the curator's voice.",
						"- Don't invent facts about specific recipes you weren't given.",
						"- Don't promise anything (e.g. 'these are the best…').",
						'- It is fine to say very little if there is little to say.'
					].join('\n')
				},
				{
					role: 'user',
					content: userMsg
				}
			]
		});

		if (!result.ok && result.error.category !== 'empty_response') {
			// The client's `[ai]` line already carries status + category.
			return json({ success: false, error: 'AI request failed' }, { status: 502 });
		}

		const intro = result.ok ? result.text.trim() : '';
		if (!intro) {
			return json({ success: false, error: 'No content returned' }, { status: 502 });
		}
		return json({ success: true, introduction: intro });
	} catch (err) {
		console.error('[cookbook-intro] error', safeErrorSummary(err));
		return json({ success: false, error: 'AI request failed' }, { status: 502 });
	}
};
