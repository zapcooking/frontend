/**
 * Nourish API — Recipe Intelligence Scoring
 *
 * Uses OpenAI GPT-4o-mini to analyze recipe ingredients and return
 * three food quality scores: Gut, Protein, and Real Food.
 *
 * POST /api/nourish
 *
 * Authorization: NIP-98 (`Nostr <base64 kind-27235 event>`) signed over
 * this request; required whenever the membership gate is on. The caller's
 * identity is the signing pubkey. A `pubkey` field in the body is ignored.
 *
 * Body:
 * {
 *   eventId: string,
 *   title: string,
 *   ingredients: string[],
 *   tags: string[],
 *   servings: string,
 *   recipePubkey?: string,     // hex — required for pantry publish
 *   recipeDTag?: string,       // required for pantry publish
 *   contentHash?: string       // SHA-256 hex — required for pantry publish
 * }
 *
 * Success response:
 * {
 *   success: true,
 *   scores: NourishScores,              // includes cacheVersion
 *   improvements: string[],             // up to 5
 *   ingredient_signals: IngredientSignal[],
 *   macros?: NourishMacros,             // v4 — omitted when unusable
 *   labels?: NourishLabel[],            // v4 — derived discovery labels
 *   promptVersion: string,              // model/prompt identity
 *   contentHash?: string,               // echoed when valid
 *   createdAt: number                   // unix seconds
 * }
 *
 * Error response:
 * {
 *   success: false,
 *   error: string
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { NOURISH_PROMPT_VERSION } from '$lib/nourish/types';
import { runScoringPipeline } from '$lib/nourish/scoringEngine.server';
import { authenticateNourish, requireMembership } from './membershipCheck';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import {
	NOURISH_SCORE_LIMITS,
	countAiRequest,
	readBoundedBody
} from '$lib/server/ai/rateLimits.server';

const MAX_NOURISH_BODY_BYTES = 256 * 1024;

export const POST: RequestHandler = async ({ request, platform }) => {
	try {
		const ai = createAiClient(platform);
		const unavailable = ai.check('nourish-score');
		if (unavailable) {
			return json(
				{ success: false, error: 'OpenAI API key not configured' },
				{ status: unavailable.category === 'disabled' ? 503 : 500 }
			);
		}

		// Read the body ONCE as bytes: the NIP-98 payload hash is computed over
		// exactly these bytes, and the JSON is parsed from the same buffer.
		const bodyRead = await readBoundedBody(request, MAX_NOURISH_BODY_BYTES);
		if (!bodyRead.ok) {
			return json(
				{
					success: false,
					error: bodyRead.reason === 'too-large' ? 'Request body is too large' : 'Invalid request body'
				},
				{ status: 400 }
			);
		}
		const bodyBytes = bodyRead.bytes;
		let body: any;
		try {
			body = JSON.parse(new TextDecoder().decode(bodyBytes));
		} catch {
			return json({ success: false, error: 'Invalid request body' }, { status: 400 });
		}
		const { eventId, title, ingredients, tags, servings, recipePubkey, recipeDTag, contentHash } = body;

		// Validate request
		if (!ingredients || !Array.isArray(ingredients) || ingredients.length === 0) {
			return json(
				{ success: false, error: 'Ingredients list is required' },
				{ status: 400 }
			);
		}

		if (!eventId || typeof eventId !== 'string') {
			return json(
				{ success: false, error: 'Event ID is required' },
				{ status: 400 }
			);
		}

		// Identity from the signature, then membership (fail-closed)
		const auth = await authenticateNourish(request, bodyBytes, platform);
		if (auth instanceof Response) return auth;
		const membershipError = await requireMembership(auth.pubkey, platform);
		if (membershipError) return membershipError;

		const limited = await countAiRequest(
			(platform?.env as any)?.SCHEDULER_DB,
			auth.pubkey ?? 'dev',
			NOURISH_SCORE_LIMITS
		);
		if (limited === 'unavailable') {
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: 'Nourish scoring is temporarily unavailable. Please try again shortly.'
				},
				{ status: 503 }
			);
		}
		if (limited) {
			return json(
				{
					success: false,
					code: 'RATE_LIMITED',
					error: 'You have reached the Nourish scoring limit for now. Please try again later.',
					retryAfter: limited.retryAfter
				},
				{ status: 429, headers: { 'Retry-After': String(limited.retryAfter) } }
			);
		}

		// Run the shared scoring pipeline (prompt → AI → parse → validate)
		const pipelineResult = await runScoringPipeline(ai, {
			title,
			ingredients,
			tags,
			servings
		});
		if (!pipelineResult.ok) {
			return json(
				{ success: false, error: pipelineResult.error },
				{ status: pipelineResult.status }
			);
		}
		const { scores, improvements, ingredientSignals, audienceScores, macros, labels } =
			pipelineResult;
		const ingredient_signals = ingredientSignals;

		// Publish Nourish event to relay (awaited — not fire-and-forget).
		// On CF Workers, background WebSocket tasks die after response. We await
		// the publish before returning so it actually completes. Adds ~1-2s to
		// the response, but GPT already takes 2-5s so this is acceptable.
		const HEX_64_RE = /^[a-fA-F0-9]{64}$/;
		const validRecipePubkey = typeof recipePubkey === 'string' && HEX_64_RE.test(recipePubkey.trim());
		const validContentHash = typeof contentHash === 'string' && HEX_64_RE.test(contentHash.trim());
		const validRecipeDTag = typeof recipeDTag === 'string' && recipeDTag.trim().length > 0 && recipeDTag.trim().length <= 200;

		if (validRecipePubkey && validRecipeDTag && validContentHash) {
			const NOTIFICATION_PRIVATE_KEY = (platform?.env as any)?.NOTIFICATION_PRIVATE_KEY || env.NOTIFICATION_PRIVATE_KEY;
			if (NOTIFICATION_PRIVATE_KEY) {
				try {
					const { publishNourishEvent } = await import('$lib/nourish/nourishPublisher.server');
					const published = await publishNourishEvent({
						privateKey: NOTIFICATION_PRIVATE_KEY,
						recipePubkey: recipePubkey.trim(),
						recipeDTag: recipeDTag.trim(),
						contentHash: contentHash.trim(),
						scores,
						improvements,
						ingredientSignals: ingredient_signals,
						audienceScores,
						macros,
						labels
					});
					// No recipe identifier: paired with request timing it would
					// record which recipe a member was looking at.
					console.log(`[Nourish] Publish ${published ? 'succeeded' : 'failed'}`);
				} catch (err) {
					console.error('[Nourish] Failed to publish event:', safeErrorSummary(err));
				}
			}
		}

		return json({
			success: true,
			scores,
			improvements,
			ingredient_signals,
			audience_scores: audienceScores,
			...(macros ? { macros } : {}),
			labels,
			// Identity fields — let clients cache/reconcile by promptVersion
			// + contentHash + createdAt instead of inferring from cacheVersion.
			promptVersion: NOURISH_PROMPT_VERSION,
			contentHash: validContentHash ? contentHash.trim() : undefined,
			createdAt: Math.floor(Date.now() / 1000)
		});
	} catch (error: any) {
		console.error('[Nourish] Error:', safeErrorSummary(error));
		return json(
			{ success: false, error: error.message || 'An unexpected error occurred' },
			{ status: 500 }
		);
	}
};
