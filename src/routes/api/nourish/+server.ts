/**
 * Nourish API — Recipe Intelligence Scoring
 *
 * Analyzes recipe ingredients and returns food quality scores, macros,
 * and discovery labels.
 *
 * POST /api/nourish
 *
 * Authorization: NIP-98 (`Nostr <base64 kind-27235 event>`) signed over
 * this request; required whenever the membership gate is on. The caller's
 * identity is the signing pubkey. A `pubkey` field in the body is ignored.
 *
 * Recipe resolution:
 * - Path A: `recipeEvent` carries a signed kind-30023 Nostr event. Its hash,
 *   signature, kind, and `d` tag are verified directly without a relay fetch.
 * - Path B: Without `recipeEvent`, `recipePubkey` + `recipeDTag` are resolved
 *   against the fixed recipe relays, verifying signatures and selecting the
 *   newest valid event.
 *
 * Title, ingredients, tags, servings, and contentHash are always derived from
 * the verified kind-30023 event; legacy body fields are accepted and ignored.
 * Any matching stored kind-30078 score (same content_hash and prompt_version)
 * is returned before counting against rate limits or calling AI.
 *
 * Success response:
 * {
 *   success: true,
 *   scores: NourishScores,              // includes cacheVersion
 *   improvements: string[],             // up to 5
 *   ingredient_signals: IngredientSignal[],
 *   audience_scores?: AudienceScores,
 *   macros?: NourishMacros,             // v4 — omitted when unusable
 *   labels?: NourishLabel[],            // v4 — derived discovery labels
 *   promptVersion: string,              // model/prompt identity
 *   contentHash: string,                // SHA-256 hex of verified recipe content
 *   createdAt: number,                  // unix seconds
 *   updatedAt?: number                  // present when returning a rescored record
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
import {
	MAX_NOURISH_PROMPT_INPUT_BYTES,
	extractRecipeForScoring,
	fetchRecipeFromRelays,
	fetchStoredNourishScore,
	isNewerRecipeEvent,
	measureNourishPromptInputBytes,
	pickMatchingStoredScore,
	resolveServicePubkey,
	verifyRecipeEvent,
	type ExtractedRecipe,
	type StoredNourishScore
} from '$lib/nourish/nourishRecipe.server';
import { authenticateNourish, requireMembership } from './membershipCheck';
import { createAiClient, safeErrorSummary } from '$lib/server/ai';
import {
	NOURISH_SCORE_LIMITS,
	countAiRequest,
	readBoundedBody
} from '$lib/server/ai/rateLimits.server';

const MAX_NOURISH_BODY_BYTES = 256 * 1024;
const HEX_64_RE = /^[a-fA-F0-9]{64}$/;

function jsonStoredScore(s: StoredNourishScore) {
	return json({
		success: true,
		scores: s.scores,
		improvements: s.improvements,
		ingredient_signals: s.ingredientSignals,
		...(s.audienceScores ? { audience_scores: s.audienceScores } : {}),
		...(s.macros ? { macros: s.macros } : {}),
		labels: s.labels,
		promptVersion: s.promptVersion,
		contentHash: s.contentHash,
		createdAt: s.createdAt,
		...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {})
	});
}

function jsonTryAgain() {
	return json(
		{
			success: false,
			code: 'TRY_AGAIN',
			error: "Nourish scoring isn't available right now. Try again in a bit."
		},
		{ status: 503 }
	);
}

export const POST: RequestHandler = async ({ request, platform, getClientAddress }) => {
	try {
		const ai = createAiClient(platform);
		const unavailable = ai.check('nourish-score');
		if (unavailable) {
			return json(
				{ success: false, error: 'OpenAI API key not configured' },
				{ status: unavailable.category === 'disabled' ? 503 : 500 }
			);
		}

		// Read the body ONCE as bytes: bounded before parsing, and hashed for NIP-98.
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
		let body: Record<string, unknown>;
		try {
			const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return json({ success: false, error: 'Invalid request body' }, { status: 400 });
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return json({ success: false, error: 'Invalid request body' }, { status: 400 });
		}

		// Identity from the signature, then membership (fail-closed)
		const auth = await authenticateNourish(request, bodyBytes, platform);
		if (auth instanceof Response) return auth;
		const membershipError = await requireMembership(auth.pubkey, platform);
		if (membershipError) return membershipError;

		const NOTIFICATION_PRIVATE_KEY =
			(platform?.env as any)?.NOTIFICATION_PRIVATE_KEY || env.NOTIFICATION_PRIVATE_KEY;
		const servicePubkey = resolveServicePubkey(NOTIFICATION_PRIVATE_KEY);

		// Resolve the verified kind-30023 recipe event (Path A or Path B) and check
		// stored service-signed Nourish scores before counting or calling AI.
		let extracted: ExtractedRecipe;
		if (body.recipeEvent !== undefined) {
			const sentRecipe = verifyRecipeEvent(body.recipeEvent);
			if (!sentRecipe) {
				return json({ success: false, error: 'Invalid recipe event' }, { status: 400 });
			}
			const sentExtracted = extractRecipeForScoring(sentRecipe);

			// Read stored score and check fixed relays for a newer recipe version in parallel.
			const recipeFetchAbort = new AbortController();
			const storedPromise = fetchStoredNourishScore({
				recipePubkey: sentExtracted.recipePubkey,
				recipeDTag: sentExtracted.recipeDTag,
				contentHash: sentExtracted.contentHash,
				servicePubkey
			});
			const recipeFetchPromise = fetchRecipeFromRelays(
				sentExtracted.recipePubkey,
				sentExtracted.recipeDTag,
				{ signal: recipeFetchAbort.signal }
			);

			const stored = await storedPromise;
			if (stored.status === 'hit') {
				recipeFetchAbort.abort();
				return jsonStoredScore(stored.score);
			}

			const recipeFetch = await recipeFetchPromise;
			const newerRecipe =
				recipeFetch.recipe && isNewerRecipeEvent(recipeFetch.recipe, sentRecipe)
					? recipeFetch.recipe
					: null;

			if (newerRecipe) {
				extracted = extractRecipeForScoring(newerRecipe);
				const newerStoredMatch = pickMatchingStoredScore(stored.scores, extracted.contentHash);
				if (newerStoredMatch) {
					return jsonStoredScore(newerStoredMatch);
				}
				if (stored.status === 'unavailable') {
					return jsonTryAgain();
				}
			} else {
				if (!recipeFetch.anyRelayFinished || stored.status === 'unavailable') {
					return jsonTryAgain();
				}
				extracted = sentExtracted;
			}
		} else {
			const rawPubkey = typeof body.recipePubkey === 'string' ? body.recipePubkey.trim() : '';
			const rawDTag = typeof body.recipeDTag === 'string' ? body.recipeDTag.trim() : '';
			if (!HEX_64_RE.test(rawPubkey) || rawDTag.length === 0 || rawDTag.length > 200) {
				return json(
					{ success: false, error: 'Recipe event or valid recipe address is required' },
					{ status: 400 }
				);
			}
			const recipeFetch = await fetchRecipeFromRelays(rawPubkey.toLowerCase(), rawDTag);
			if (!recipeFetch.recipe) {
				if (!recipeFetch.anyRelayFinished) {
					return jsonTryAgain();
				}
				return json(
					{
						success: false,
						error: "We couldn't find this recipe on our relays yet. Try again in a few minutes."
					},
					{ status: 404 }
				);
			}

			extracted = extractRecipeForScoring(recipeFetch.recipe);
			const stored = await fetchStoredNourishScore({
				recipePubkey: extracted.recipePubkey,
				recipeDTag: extracted.recipeDTag,
				contentHash: extracted.contentHash,
				servicePubkey
			});
			if (stored.status === 'hit') {
				return jsonStoredScore(stored.score);
			}
			if (stored.status === 'unavailable') {
				return jsonTryAgain();
			}
		}

		// Derive all scoring inputs and the content hash from the resolved verified event.
		const { recipePubkey, recipeDTag, title, ingredients, tags, servings, contentHash } = extracted;

		if (ingredients.length === 0) {
			return json(
				{ success: false, error: 'No ingredients found in this recipe.' },
				{ status: 400 }
			);
		}

		if (
			measureNourishPromptInputBytes({ title, servings, tags, ingredients }) >
			MAX_NOURISH_PROMPT_INPUT_BYTES
		) {
			return json(
				{ success: false, error: 'This recipe is too long for Nourish analysis.' },
				{ status: 400 }
			);
		}

		// Count only when an AI call is about to run (after auth, recipe, and stored-score checks).
		let visitor = auth.pubkey;
		if (!visitor) {
			try {
				visitor = getClientAddress();
			} catch {
				visitor = '127.0.0.1';
			}
		}

		const limited = await countAiRequest(
			(platform?.env as any)?.SCHEDULER_DB,
			visitor,
			NOURISH_SCORE_LIMITS
		);
		if (limited === 'unavailable') {
			return json(
				{
					success: false,
					code: 'TRY_AGAIN',
					error: "Nourish scoring isn't available right now. Try again in a bit."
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
		// On CF Workers, background WebSocket tasks die after response.
		if (NOTIFICATION_PRIVATE_KEY) {
			try {
				const { publishNourishEvent } = await import('$lib/nourish/nourishPublisher.server');
				const published = await publishNourishEvent({
					privateKey: NOTIFICATION_PRIVATE_KEY,
					recipePubkey,
					recipeDTag,
					contentHash,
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

		return json({
			success: true,
			scores,
			improvements,
			ingredient_signals,
			audience_scores: audienceScores,
			...(macros ? { macros } : {}),
			labels,
			promptVersion: NOURISH_PROMPT_VERSION,
			contentHash,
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
