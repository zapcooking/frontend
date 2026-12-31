/**
 * Recipe verification, relay resolution, stored-score reuse, and limit
 * ordering tests for POST /api/nourish (ZC-SEC-067).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import { createRateDatabase } from '../../../test/rateDatabase';
import { NOURISH_SCORE_LIMITS } from '$lib/server/ai/rateLimits.server';
import { computeContentHash, buildNourishDTag } from '$lib/nourish/nourishRelay';
import { buildNourishEventParts } from '$lib/nourish/nourishPublisher.server';
import {
	MAX_NOURISH_PROMPT_INPUT_BYTES,
	PANTRY_RELAY,
	PUBLIC_PUBLISH_RELAYS,
	RECIPE_FETCH_RELAYS,
	STORED_SCORE_RELAYS,
	extractRecipeForScoring,
	measureNourishPromptInputBytes,
	verifyRecipeEvent
} from '$lib/nourish/nourishRecipe.server';
import { NOURISH_CACHE_VERSION, NOURISH_PROMPT_VERSION, type NourishScores } from '$lib/nourish/types';

const mocks = vi.hoisted(() => ({
	verifyNip98: vi.fn(),
	checkMembership: vi.fn(),
	runScoringPipeline: vi.fn(),
	publishNourishEvent: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));
vi.mock('$lib/nourish/scoringEngine.server', () => ({
	runScoringPipeline: mocks.runScoringPipeline
}));
vi.mock('$lib/nourish/nourishPublisher.server', async (orig: () => Promise<unknown>) => {
	const real = (await orig()) as typeof import('$lib/nourish/nourishPublisher.server');
	return { ...real, publishNourishEvent: mocks.publishNourishEvent };
});

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/nourish';
const MEMBER = 'a'.repeat(64);

// Deterministic synthetic secret keys (32 bytes each) for signing test events.
const AUTHOR_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const AUTHOR_PK = getPublicKey(AUTHOR_SK);
const OTHER_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 33);
const SERVICE_SK_HEX = '22'.repeat(32);
const SERVICE_SK = Uint8Array.from({ length: 32 }, () => 0x22);
const SERVICE_PK = getPublicKey(SERVICE_SK);

function sampleScores(overallScore = 7): NourishScores {
	const dim = (score: number) => ({ score, label: 'Strong', reason: 'test' });
	return {
		gut: dim(overallScore),
		protein: dim(overallScore),
		realFood: dim(overallScore),
		antiInflammatory: dim(overallScore),
		bloodSugar: dim(overallScore),
		immuneSupportive: dim(overallScore),
		brainHealth: dim(overallScore),
		heartHealth: dim(overallScore),
		overall: { score: overallScore, label: 'Strong', reason: 'weighted' },
		summary: 'Balanced recipe.',
		cacheVersion: NOURISH_CACHE_VERSION
	};
}

function makeSignedRecipe(opts: {
	sk?: Uint8Array;
	dTag?: string;
	title?: string;
	ingredients?: string[];
	tags?: string[];
	servings?: string;
	createdAt?: number;
	kind?: number;
	contentOverride?: string;
} = {}) {
	const sk = opts.sk ?? AUTHOR_SK;
	const dTag = opts.dTag ?? 'lentil-stew';
	const title = opts.title ?? 'Lentil Stew';
	const ingredients = opts.ingredients ?? ['1 cup lentils', '2 carrots', '1 onion'];
	const servings = opts.servings ?? '4';
	const tags: string[][] = [];
	if (dTag) tags.push(['d', dTag]);
	if (title) tags.push(['title', title]);
	for (const t of opts.tags ?? ['zapcooking', 'soup']) tags.push(['t', t]);

	const content =
		opts.contentOverride ??
		[
			'## Details',
			`- 🍽️ Servings: ${servings}`,
			'',
			'## Ingredients',
			...ingredients.map((i) => `- ${i}`),
			'',
			'## Directions',
			'1. Simmer ingredients together until tender.'
		].join('\n');

	return finalizeEvent(
		{
			kind: opts.kind ?? 30023,
			created_at: opts.createdAt ?? 1700000100,
			tags,
			content
		},
		sk
	);
}

function makeSignedStoredScore(opts: {
	sk?: Uint8Array;
	recipePubkey: string;
	recipeDTag: string;
	contentHash: string;
	promptVersion?: string;
	overallScore?: number;
	createdAt?: number;
	updatedAt?: number;
}) {
	const sk = opts.sk ?? SERVICE_SK;
	const scores = sampleScores(opts.overallScore ?? 8);
	const { tags, content } = buildNourishEventParts({
		recipePubkey: opts.recipePubkey,
		recipeDTag: opts.recipeDTag,
		contentHash: opts.contentHash,
		scores,
		improvements: ['Add fresh herbs'],
		ingredientSignals: [{ name: 'lentils', signals: ['fiber'], contribution: 'gut' }],
		audienceScores: { kidFriendly: { score: 7, label: 'Strong', reason: 'mild' } },
		macros: {
			perServing: { kcal: 320, protein_g: 18, carbs_g: 42, fat_g: 6 },
			servingsUsed: 4,
			servingsParsed: true,
			confidence: 'estimate',
			method: 'llm-per100g-v1'
		},
		labels: ['addedsugar:free'],
		createdAt: opts.createdAt ?? 1700000200,
		updatedAt: opts.updatedAt
	});

	const finalTags =
		opts.promptVersion !== undefined
			? tags.map((t) => (t[0] === 'prompt_version' ? ['prompt_version', opts.promptVersion!] : t))
			: tags;
	if (opts.promptVersion !== undefined) {
		content.promptVersion = opts.promptVersion;
	}

	return finalizeEvent(
		{
			kind: 30078,
			created_at: opts.createdAt ?? 1700000200,
			tags: finalTags,
			content: JSON.stringify(content)
		},
		sk
	);
}

type RelayScript = (url: string, filter: Record<string, unknown>) => {
	mode: 'eose' | 'closed' | 'error' | 'throw' | 'hang';
	events?: unknown[];
};

function installMockRelays(script: RelayScript) {
	const contactedUrls: string[] = [];
	class ScriptedWebSocket {
		static readonly OPEN = 1;
		static readonly CONNECTING = 0;
		readyState = 1;
		onopen: (() => void) | null = null;
		onmessage: ((ev: { data: string }) => void) | null = null;
		onerror: (() => void) | null = null;
		onclose: (() => void) | null = null;
		private url: string;

		constructor(url: string) {
			this.url = url;
			contactedUrls.push(url);
			const probe = script(url, {});
			if (probe.mode === 'throw') {
				throw new Error(`connect failed ${url}`);
			}
			queueMicrotask(() => {
				if (probe.mode === 'error') {
					this.onerror?.();
					return;
				}
				this.onopen?.();
			});
		}

		send(raw: string) {
			const parsed = JSON.parse(raw);
			if (parsed[0] !== 'REQ') return;
			const subId = parsed[1];
			const filter = parsed[2] ?? {};
			const plan = script(this.url, filter);
			queueMicrotask(() => {
				if (plan.mode === 'hang') return;
				if (plan.mode === 'error') {
					this.onerror?.();
					return;
				}
				for (const ev of plan.events ?? []) {
					this.onmessage?.({ data: JSON.stringify(['EVENT', subId, ev]) });
				}
				if (plan.mode === 'closed') {
					this.onmessage?.({ data: JSON.stringify(['CLOSED', subId, 'error: unavailable']) });
				} else {
					this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) });
				}
			});
		}

		close() {
			this.readyState = 3;
		}
	}

	vi.stubGlobal('WebSocket', ScriptedWebSocket);
	return { contactedUrls };
}

let db: ReturnType<typeof createRateDatabase>;

function makeEvent(
	body: unknown,
	opts: { env?: Record<string, unknown>; rawBody?: string; clientIp?: string } = {}
) {
	const request = new Request(ENDPOINT, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
		body: opts.rawBody ?? JSON.stringify(body)
	});
	return {
		request,
		getClientAddress: () => opts.clientIp ?? '203.0.113.9',
		platform: {
			env: opts.env ?? {
				OPENAI_API_KEY: 'test-key',
				MEMBERSHIP_ENABLED: 'true',
				RELAY_API_SECRET: 'relay-secret',
				NOTIFICATION_PRIVATE_KEY: SERVICE_SK_HEX,
				SCHEDULER_DB: db
			}
		}
	} as Parameters<typeof POST>[0];
}

beforeEach(() => {
	vi.stubEnv('DEV', false);
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	db = createRateDatabase();
	mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
	mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
	mocks.publishNourishEvent.mockReset().mockResolvedValue(true);
	mocks.runScoringPipeline.mockReset().mockResolvedValue({
		ok: true,
		scores: sampleScores(6),
		improvements: ['Add leafy greens'],
		ingredientSignals: [{ name: 'lentils', signals: ['fiber'], contribution: 'gut' }],
		audienceScores: { kidFriendly: { score: 6, label: 'Moderate', reason: 'ok' } },
		macros: undefined,
		labels: ['addedsugar:free']
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('POST /api/nourish recipe derivation (Path A & Path B)', () => {
	it('scores from the verified recipe event and publishes its content hash, ignoring body fields', async () => {
		const recipe = makeSignedRecipe({
			dTag: 'real-stew',
			title: 'Real Lentil Stew',
			ingredients: ['1 cup green lentils', '2 carrots'],
			tags: ['zapcooking', 'vegan'],
			servings: '4'
		});
		const expectedHash = await computeContentHash(recipe.content);
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		const res = await POST(
			makeEvent({
				eventId: recipe.id,
				recipeEvent: recipe,
				title: 'Different Title In Body',
				ingredients: ['10 cups white sugar', '5 sticks butter'],
				tags: ['dessert'],
				servings: '99',
				recipePubkey: 'f'.repeat(64),
				recipeDTag: 'other-dtag',
				contentHash: 'f'.repeat(64)
			})
		);

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.success).toBe(true);
		expect(data.contentHash).toBe(expectedHash);

		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.runScoringPipeline.mock.calls[0][1]).toEqual({
			title: 'Real Lentil Stew',
			ingredients: ['1 cup green lentils', '2 carrots'],
			tags: ['zapcooking', 'vegan'],
			servings: '4'
		});

		expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
		expect(mocks.publishNourishEvent.mock.calls[0][0]).toMatchObject({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'real-stew',
			contentHash: expectedHash
		});
	});

	it('Path A rejects invalid id, invalid signature, wrong kind, missing d-tag, or empty address with 400', async () => {
		const valid = makeSignedRecipe();
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		const wrongId = { ...valid, id: '0'.repeat(64) };
		const wrongSig = { ...valid, sig: '0'.repeat(128) };
		const wrongKind = makeSignedRecipe({ kind: 1 });
		const missingDTag = makeSignedRecipe({ dTag: '' });

		for (const payload of [
			{ recipeEvent: wrongId },
			{ recipeEvent: wrongSig, recipePubkey: AUTHOR_PK, recipeDTag: 'lentil-stew' },
			{ recipeEvent: wrongKind },
			{ recipeEvent: missingDTag },
			{ title: 'No address or event', ingredients: ['1 apple'] }
		]) {
			const res = await POST(makeEvent(payload));
			expect(res.status).toBe(400);
		}

		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('Path B fetches by coordinate from fixed relays, ignores invalid/mismatched events, and picks the newest', async () => {
		const older = makeSignedRecipe({
			dTag: 'bean-chili',
			title: 'Older Chili',
			ingredients: ['1 cup black beans'],
			createdAt: 1700000100
		});
		const newer = makeSignedRecipe({
			dTag: 'bean-chili',
			title: 'Newer Chili',
			ingredients: ['2 cups kidney beans', '1 bell pepper'],
			createdAt: 1700000500
		});
		const badSig = { ...newer, created_at: 1700000900, sig: '0'.repeat(128) };
		const otherAuthor = makeSignedRecipe({
			sk: OTHER_SK,
			dTag: 'bean-chili',
			title: 'Other Author Chili',
			ingredients: ['1 cup oats'],
			createdAt: 1700000999
		});
		const otherDTag = makeSignedRecipe({
			dTag: 'different-recipe',
			title: 'Different DTag',
			ingredients: ['1 cup rice'],
			createdAt: 1700000999
		});
		const expectedHash = await computeContentHash(newer.content);

		const { contactedUrls } = installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [older, badSig, otherAuthor] };
				if (url === 'wss://nos.lol') return { mode: 'eose', events: [newer, otherDTag] };
				return { mode: 'eose', events: [] };
			}
			return { mode: 'eose', events: [] };
		});

		// Legacy client body shape (no recipeEvent, plus an ignored caller relay hint).
		const res = await POST(
			makeEvent({
				eventId: older.id,
				title: 'Body Title Ignored',
				ingredients: ['1 lb frosting'],
				tags: ['sweet'],
				servings: '1',
				recipePubkey: AUTHOR_PK,
				recipeDTag: 'bean-chili',
				contentHash: 'e'.repeat(64),
				relays: ['wss://caller-supplied.example']
			})
		);

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.success).toBe(true);
		expect(data.scores.overall.score).toBe(6);
		expect(data.contentHash).toBe(expectedHash);

		expect(contactedUrls).not.toContain('wss://caller-supplied.example');
		for (const relay of RECIPE_FETCH_RELAYS) {
			expect(contactedUrls).toContain(relay);
		}
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.runScoringPipeline.mock.calls[0][1]).toMatchObject({
			title: 'Newer Chili',
			ingredients: ['2 cups kidney beans', '1 bell pepper']
		});
		expect(mocks.publishNourishEvent.mock.calls[0][0]).toMatchObject({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'bean-chili',
			contentHash: expectedHash
		});
	});

	it('Path B returns 404 without publishing or counting when no valid recipe is found', async () => {
		const badSig = { ...makeSignedRecipe({ dTag: 'missing-recipe' }), sig: '0'.repeat(128) };
		installMockRelays((_url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'eose', events: [badSig] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(
			makeEvent({
				eventId: 'e'.repeat(64),
				recipePubkey: AUTHOR_PK,
				recipeDTag: 'missing-recipe'
			})
		);

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({
			success: false,
			error: "We couldn't find this recipe on our relays yet. Try again in a few minutes."
		});
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});
});

describe('POST /api/nourish stored-score lookup and preservation', () => {
	it('returns a matching stored score (same content_hash and prompt_version) with no AI call, publish, or count', async () => {
		const recipe = makeSignedRecipe({ dTag: 'stored-stew' });
		const hash = await computeContentHash(recipe.content);
		const storedEvent = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'stored-stew',
			contentHash: hash,
			overallScore: 9,
			createdAt: 1700000300
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30078) && url === PANTRY_RELAY) {
				return { mode: 'eose', events: [storedEvent] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data).toMatchObject({
			success: true,
			promptVersion: NOURISH_PROMPT_VERSION,
			contentHash: hash,
			createdAt: 1700000300,
			improvements: ['Add fresh herbs'],
			labels: ['addedsugar:free']
		});
		expect(data.scores.overall.score).toBe(9);
		expect(data.macros.perServing.kcal).toBe(320);

		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('honors a matching stored score on a public relay when Pantry returns empty EOSE', async () => {
		const recipe = makeSignedRecipe({ dTag: 'public-stored' });
		const hash = await computeContentHash(recipe.content);
		const storedEvent = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'public-stored',
			contentHash: hash,
			overallScore: 8
		});

		installMockRelays((url, filter) => {
			if (
				Array.isArray(filter.kinds) &&
				filter.kinds.includes(30078) &&
				url === PUBLIC_PUBLISH_RELAYS[0]
			) {
				return { mode: 'eose', events: [storedEvent] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(200);
		expect((await res.json()).scores.overall.score).toBe(8);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('preserves an admin-rescored record carrying updated_at for unchanged content', async () => {
		const recipe = makeSignedRecipe({ dTag: 'admin-corrected' });
		const hash = await computeContentHash(recipe.content);
		const original = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'admin-corrected',
			contentHash: hash,
			overallScore: 4,
			createdAt: 1700000200
		});
		const adminRescore = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'admin-corrected',
			contentHash: hash,
			overallScore: 9,
			createdAt: 1700000800,
			updatedAt: 1700000800
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30078)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [adminRescore] };
				return { mode: 'eose', events: [original] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.scores.overall.score).toBe(9);
		expect(data.updatedAt).toBe(1700000800);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('replaces a stored score when content_hash differs, prompt_version is older, or signer is not the service key', async () => {
		const recipe = makeSignedRecipe({ dTag: 'needs-refresh' });
		const hash = await computeContentHash(recipe.content);

		const cases = [
			makeSignedStoredScore({
				recipePubkey: AUTHOR_PK,
				recipeDTag: 'needs-refresh',
				contentHash: '9'.repeat(64)
			}),
			makeSignedStoredScore({
				recipePubkey: AUTHOR_PK,
				recipeDTag: 'needs-refresh',
				contentHash: hash,
				promptVersion: '3'
			}),
			makeSignedStoredScore({
				sk: OTHER_SK,
				recipePubkey: AUTHOR_PK,
				recipeDTag: 'needs-refresh',
				contentHash: hash
			})
		];

		for (const candidate of cases) {
			mocks.runScoringPipeline.mockClear();
			mocks.publishNourishEvent.mockClear();
			installMockRelays((url, filter) => {
				if (Array.isArray(filter.kinds) && filter.kinds.includes(30078) && url === PANTRY_RELAY) {
					return { mode: 'eose', events: [candidate] };
				}
				return { mode: 'eose', events: [] };
			});

			const res = await POST(makeEvent({ recipeEvent: recipe }));
			expect(res.status).toBe(200);
			expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
			expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
		}
	});

	for (const mode of ['throw', 'error', 'closed'] as const) {
		it(`returns 503 with no AI call, publish, or count when Pantry stored-score read ends with ${mode}`, async () => {
			const recipe = makeSignedRecipe({ dTag: `pantry-${mode}` });
			const { contactedUrls } = installMockRelays((url) => {
				if (url === PANTRY_RELAY) return { mode };
				return { mode: 'eose', events: [] };
			});

			const res = await POST(makeEvent({ recipeEvent: recipe }));
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ success: false, code: 'TRY_AGAIN' });
			expect(contactedUrls).toContain(PANTRY_RELAY);
			for (const relay of STORED_SCORE_RELAYS) {
				expect(contactedUrls).toContain(relay);
			}
			expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
			expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
			expect(db.rows('rate_counts')).toHaveLength(0);
		});
	}

	it('returns 503 with no AI call, publish, or count when Pantry stored-score read times out', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const recipe = makeSignedRecipe({ dTag: 'pantry-timeout' });
		installMockRelays((url) => {
			if (url === PANTRY_RELAY) return { mode: 'hang' };
			return { mode: 'eose', events: [] };
		});

		const pending = POST(makeEvent({ recipeEvent: recipe }));
		await vi.advanceTimersByTimeAsync(4000);
		const res = await pending;

		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({ success: false, code: 'TRY_AGAIN' });
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});
});

describe('POST /api/nourish body cap and post-lookup counting', () => {
	it('rejects a raw body over 256 KiB before JSON parsing, relay reads, or counting', async () => {
		const { contactedUrls } = installMockRelays(() => ({ mode: 'eose', events: [] }));
		const oversizedInvalidJson = '{' + 'x'.repeat(260 * 1024);

		const res = await POST(makeEvent(null, { rawBody: oversizedInvalidJson }));
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe('Request body is too large');
		expect(contactedUrls).toHaveLength(0);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('counts only fresh AI calls; stored hits still return 200 after the member hits 429', async () => {
		const freshRecipe = makeSignedRecipe({ dTag: 'fresh-count' });
		const cachedRecipe = makeSignedRecipe({ dTag: 'cached-count' });
		const cachedHash = await computeContentHash(cachedRecipe.content);
		const cachedStored = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'cached-count',
			contentHash: cachedHash,
			overallScore: 8
		});
		const cachedDTag = buildNourishDTag(AUTHOR_PK, 'cached-count');

		installMockRelays((url, filter) => {
			if (
				url === PANTRY_RELAY &&
				Array.isArray(filter.kinds) &&
				filter.kinds.includes(30078) &&
				Array.isArray(filter['#d']) &&
				filter['#d'].includes(cachedDTag)
			) {
				return { mode: 'eose', events: [cachedStored] };
			}
			return { mode: 'eose', events: [] };
		});

		for (let i = 0; i < NOURISH_SCORE_LIMITS.perHour; i++) {
			expect((await POST(makeEvent({ recipeEvent: freshRecipe }))).status).toBe(200);
		}
		const limited = await POST(makeEvent({ recipeEvent: freshRecipe }));
		expect(limited.status).toBe(429);
		expect(limited.headers.get('Retry-After')).toBe('3600');
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(NOURISH_SCORE_LIMITS.perHour);

		// A stored score is still returned with no AI call even when the caller is at 429.
		const cachedRes = await POST(makeEvent({ recipeEvent: cachedRecipe }));
		expect(cachedRes.status).toBe(200);
		expect((await cachedRes.json()).scores.overall.score).toBe(8);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(NOURISH_SCORE_LIMITS.perHour);
		expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(NOURISH_SCORE_LIMITS.perHour);
	});

	it('enforces the site-wide daily limit without logging caller keys', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const recipe = makeSignedRecipe({ dTag: 'site-cap' });
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '1'.repeat(64) });
		expect((await POST(makeEvent({ recipeEvent: recipe }))).status).toBe(200);

		for (const row of db.rows('rate_counts')) {
			if (String(row.key).startsWith(`${NOURISH_SCORE_LIMITS.siteScope}:`)) {
				await db
					.prepare('UPDATE rate_counts SET count = ? WHERE key = ?')
					.bind(NOURISH_SCORE_LIMITS.sitePerDay, row.key)
					.run();
			}
		}

		const extraPubkey = '9'.repeat(64);
		mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(429);
		expect(res.headers.get('Retry-After')).toBe('86400');
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(extraPubkey);
	});

	it('counts by client IP in local dev when the membership gate is off', async () => {
		vi.stubEnv('DEV', true);
		const recipe = makeSignedRecipe({ dTag: 'dev-ip-count' });
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		const devEnv = {
			OPENAI_API_KEY: 'test-key',
			MEMBERSHIP_ENABLED: 'false',
			NOTIFICATION_PRIVATE_KEY: SERVICE_SK_HEX,
			SCHEDULER_DB: db
		};

		for (let i = 0; i < NOURISH_SCORE_LIMITS.perHour; i++) {
			expect(
				(await POST(makeEvent({ recipeEvent: recipe }, { env: devEnv, clientIp: '198.51.100.4' }))).status
			).toBe(200);
		}
		const limited = await POST(
			makeEvent({ recipeEvent: recipe }, { env: devEnv, clientIp: '198.51.100.4' })
		);
		expect(limited.status).toBe(429);

		// A different client IP in local dev has its own bucket.
		const otherIp = await POST(
			makeEvent({ recipeEvent: recipe }, { env: devEnv, clientIp: '198.51.100.5' })
		);
		expect(otherIp.status).toBe(200);
		expect(SERVICE_PK).toMatch(/^[a-f0-9]{64}$/);
	});
});

function buildRecipeAtExactBytes(opts: {
	dTag: string;
	targetBytes: number;
	unit?: string;
	createdAt?: number;
}) {
	const unit = opts.unit ?? 'a';
	const unitBytes = new TextEncoder().encode(unit).length;
	const base = makeSignedRecipe({
		dTag: opts.dTag,
		title: 'Sized Recipe',
		servings: '4',
		tags: ['soup'],
		ingredients: ['x'],
		createdAt: opts.createdAt
	});
	const baseExtracted = extractRecipeForScoring(verifyRecipeEvent(base)!);
	// Subtract the 1-byte placeholder ingredient 'x' to get exact overhead (`- ` + title/servings/tags).
	const overhead = measureNourishPromptInputBytes(baseExtracted) - 1;
	const remaining = opts.targetBytes - overhead;
	const repeatCount = Math.floor(remaining / unitBytes);
	const remainder = remaining - repeatCount * unitBytes;
	const ingredient = unit.repeat(repeatCount) + 'x'.repeat(remainder);

	const recipe = makeSignedRecipe({
		dTag: opts.dTag,
		title: 'Sized Recipe',
		servings: '4',
		tags: ['soup'],
		ingredients: [ingredient],
		createdAt: opts.createdAt
	});
	const measured = measureNourishPromptInputBytes(extractRecipeForScoring(verifyRecipeEvent(recipe)!));
	expect(measured).toBe(opts.targetBytes);
	return recipe;
}

describe('POST /api/nourish prompt input byte limit', () => {
	it('Path A accepts input at the 20,000-byte limit and rejects 20,001 bytes with 400 and no count', async () => {
		const atLimit = buildRecipeAtExactBytes({
			dTag: 'path-a-at-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES
		});
		const overLimit = buildRecipeAtExactBytes({
			dTag: 'path-a-over-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES + 1
		});
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		const overRes = await POST(makeEvent({ recipeEvent: overLimit }));
		expect(overRes.status).toBe(400);
		expect((await overRes.json()).error).toBe('This recipe is too long for Nourish analysis.');
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);

		const okRes = await POST(makeEvent({ recipeEvent: atLimit }));
		expect(okRes.status).toBe(200);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
	});

	it('Path B enforces the 20,000-byte limit on relay-fetched recipes', async () => {
		const atLimit = buildRecipeAtExactBytes({
			dTag: 'path-b-at-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES
		});
		const overLimit = buildRecipeAtExactBytes({
			dTag: 'path-b-over-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES + 1
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023) && url === PANTRY_RELAY) {
				const d = Array.isArray(filter['#d']) ? filter['#d'][0] : '';
				if (d === 'path-b-over-limit') return { mode: 'eose', events: [overLimit] };
				if (d === 'path-b-at-limit') return { mode: 'eose', events: [atLimit] };
			}
			return { mode: 'eose', events: [] };
		});

		const overRes = await POST(
			makeEvent({ recipePubkey: AUTHOR_PK, recipeDTag: 'path-b-over-limit' })
		);
		expect(overRes.status).toBe(400);
		expect((await overRes.json()).error).toBe('This recipe is too long for Nourish analysis.');
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);

		const okRes = await POST(
			makeEvent({ recipePubkey: AUTHOR_PK, recipeDTag: 'path-b-at-limit' })
		);
		expect(okRes.status).toBe(200);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
	});

	it('counts multi-byte UTF-8 characters by byte length rather than string length', async () => {
		// 3-byte UTF-8 characters stay far below 20,000 UTF-16 code units while crossing 20,000 bytes.
		const multiByteAtLimit = buildRecipeAtExactBytes({
			dTag: 'utf8-at-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES,
			unit: '麺'
		});
		const multiByteOverLimit = buildRecipeAtExactBytes({
			dTag: 'utf8-over-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES + 1,
			unit: '麺'
		});
		expect(multiByteOverLimit.content.length).toBeLessThan(MAX_NOURISH_PROMPT_INPUT_BYTES);
		installMockRelays(() => ({ mode: 'eose', events: [] }));

		const overRes = await POST(makeEvent({ recipeEvent: multiByteOverLimit }));
		expect(overRes.status).toBe(400);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);

		const okRes = await POST(makeEvent({ recipeEvent: multiByteAtLimit }));
		expect(okRes.status).toBe(200);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
	});

	it('still returns a matching stored score for an oversized recipe without counting or calling AI', async () => {
		const overLimit = buildRecipeAtExactBytes({
			dTag: 'stored-over-limit',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES + 500
		});
		const hash = await computeContentHash(overLimit.content);
		const stored = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'stored-over-limit',
			contentHash: hash,
			overallScore: 8
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30078) && url === PANTRY_RELAY) {
				return { mode: 'eose', events: [stored] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: overLimit }));
		expect(res.status).toBe(200);
		expect((await res.json()).scores.overall.score).toBe(8);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});
});

describe('POST /api/nourish newer-version resolution, relay unavailability, and Pantry fast-path', () => {
	it('Path A Step 1: reads stored score and newer recipe versions concurrently in one wait window', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const recipe = makeSignedRecipe({ dTag: 'concurrent-reads' });
		const slowRelay = 'wss://nos.lol';

		installMockRelays((url) => {
			if (url === slowRelay) return { mode: 'hang' };
			return { mode: 'eose', events: [] };
		});

		const pending = POST(makeEvent({ recipeEvent: recipe }));
		// Advancing slightly past a single 3.5s relay timeout finishes both reads if launched concurrently.
		await vi.advanceTimersByTimeAsync(3600);
		const res = await pending;

		expect(res.status).toBe(200);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
	});

	it('Path A Step 2 & Pantry fast-path: returns a Pantry match immediately even when another relay is silent', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const older = makeSignedRecipe({
			dTag: 'pantry-fast-path',
			title: 'Original Soup',
			ingredients: ['1 cup carrots'],
			createdAt: 1700000100
		});
		const newer = makeSignedRecipe({
			dTag: 'pantry-fast-path',
			title: 'Newer Soup',
			ingredients: ['2 cups carrots', '1 cup celery'],
			createdAt: 1700000900
		});
		const olderHash = await computeContentHash(older.content);
		const storedForOlder = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'pantry-fast-path',
			contentHash: olderHash,
			overallScore: 7
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30078)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [storedForOlder] };
				return { mode: 'hang' };
			}
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [newer] };
				return { mode: 'hang' };
			}
			return { mode: 'hang' };
		});

		// Resolves without advancing the 3.5s timeout timers at all.
		const res = await POST(makeEvent({ recipeEvent: older }));
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.scores.overall.score).toBe(7);
		expect(data.contentHash).toBe(olderHash);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('Path A Step 3: preserves a newer version corrected score when an older signed version is sent', async () => {
		const older = makeSignedRecipe({
			dTag: 'version-preserved',
			title: 'Old Version',
			ingredients: ['1 cup oats'],
			createdAt: 1700000100
		});
		const newer = makeSignedRecipe({
			dTag: 'version-preserved',
			title: 'Current Version',
			ingredients: ['1 cup oats', '1 banana', '2 tbsp walnuts'],
			createdAt: 1700000500
		});
		const newerHash = await computeContentHash(newer.content);
		const correctedScore = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'version-preserved',
			contentHash: newerHash,
			overallScore: 9,
			createdAt: 1700000600,
			updatedAt: 1700000700
		});

		installMockRelays((url, filter) => {
			if (url === PANTRY_RELAY && Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'eose', events: [newer] };
			}
			if (url === PANTRY_RELAY && Array.isArray(filter.kinds) && filter.kinds.includes(30078)) {
				return { mode: 'eose', events: [correctedScore] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: older }));
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.contentHash).toBe(newerHash);
		expect(data.scores.overall.score).toBe(9);
		expect(data.updatedAt).toBe(1700000700);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('Path A Step 3: scores the newer relay version when no stored score exists for it, and enforces the byte limit on it', async () => {
		const older = makeSignedRecipe({
			dTag: 'score-newer-version',
			title: 'Old Version',
			ingredients: ['1 cup oats'],
			createdAt: 1700000100
		});
		const newer = makeSignedRecipe({
			dTag: 'score-newer-version',
			title: 'Newer Version',
			ingredients: ['1 cup oats', '1 cup blueberries'],
			createdAt: 1700000500
		});
		const newerHash = await computeContentHash(newer.content);

		installMockRelays((url, filter) => {
			if (url === PANTRY_RELAY && Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'eose', events: [newer] };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: older }));
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.contentHash).toBe(newerHash);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.runScoringPipeline.mock.calls[0][1]).toMatchObject({
			title: 'Newer Version',
			ingredients: ['1 cup oats', '1 cup blueberries']
		});
		expect(mocks.publishNourishEvent.mock.calls[0][0]).toMatchObject({
			contentHash: newerHash
		});

		// If the newer version on relays exceeds 20,000 bytes, reject with 400 and no extra count.
		const oversizedNewer = buildRecipeAtExactBytes({
			dTag: 'score-newer-oversized',
			targetBytes: MAX_NOURISH_PROMPT_INPUT_BYTES + 1,
			createdAt: 1700000900
		});
		const smallOlder = makeSignedRecipe({
			dTag: 'score-newer-oversized',
			title: 'Small Older',
			ingredients: ['1 apple'],
			createdAt: 1700000100
		});
		mocks.runScoringPipeline.mockClear();
		const rowsBefore = db.rows('rate_counts').map((r) => ({ ...r }));

		installMockRelays((url, filter) => {
			if (url === PANTRY_RELAY && Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'eose', events: [oversizedNewer] };
			}
			return { mode: 'eose', events: [] };
		});

		const overRes = await POST(makeEvent({ recipeEvent: smallOlder }));
		expect(overRes.status).toBe(400);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toEqual(rowsBefore);
	});

	it('Path A Step 4: scores the sent version when at least one relay finishes without a newer version', async () => {
		const olderOnRelay = makeSignedRecipe({
			dTag: 'just-edited',
			title: 'Older Relay Copy',
			ingredients: ['1 cup rice'],
			createdAt: 1700000100
		});
		const justEdited = makeSignedRecipe({
			dTag: 'just-edited',
			title: 'Just Edited Copy',
			ingredients: ['1 cup brown rice', '1 cup broccoli'],
			createdAt: 1700000800
		});
		const editedHash = await computeContentHash(justEdited.content);

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [olderOnRelay] };
				return { mode: 'error' };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: justEdited }));
		expect(res.status).toBe(200);
		expect((await res.json()).contentHash).toBe(editedHash);
		expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(1);
		expect(mocks.runScoringPipeline.mock.calls[0][1]).toMatchObject({
			title: 'Just Edited Copy',
			ingredients: ['1 cup brown rice', '1 cup broccoli']
		});
	});

	it('Path A Step 5: returns 503 with nothing counted or published when no relay finishes the recipe read', async () => {
		const recipe = makeSignedRecipe({ dTag: 'recipe-read-down' });

		installMockRelays((_url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'error' };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({ success: false, code: 'TRY_AGAIN' });
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('Path B returns 503 when no relay finishes, and 404 when at least one relay finishes with no match', async () => {
		installMockRelays((_url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				return { mode: 'error' };
			}
			return { mode: 'eose', events: [] };
		});

		const unavailableRes = await POST(
			makeEvent({ recipePubkey: AUTHOR_PK, recipeDTag: 'silent-relays' })
		);
		expect(unavailableRes.status).toBe(503);
		expect(await unavailableRes.json()).toMatchObject({ success: false, code: 'TRY_AGAIN' });
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [] };
				return { mode: 'error' };
			}
			return { mode: 'eose', events: [] };
		});

		const notFoundRes = await POST(
			makeEvent({ recipePubkey: AUTHOR_PK, recipeDTag: 'confirmed-missing' })
		);
		expect(notFoundRes.status).toBe(404);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});

	it('Path B Pantry fast-path: returns a Pantry stored-score match without waiting on silent public relays', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const recipe = makeSignedRecipe({ dTag: 'path-b-pantry-fast' });
		const hash = await computeContentHash(recipe.content);
		const stored = makeSignedStoredScore({
			recipePubkey: AUTHOR_PK,
			recipeDTag: 'path-b-pantry-fast',
			contentHash: hash,
			overallScore: 9
		});

		installMockRelays((url, filter) => {
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30023)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [recipe] };
				return { mode: 'eose', events: [] };
			}
			if (Array.isArray(filter.kinds) && filter.kinds.includes(30078)) {
				if (url === PANTRY_RELAY) return { mode: 'eose', events: [stored] };
				return { mode: 'hang' };
			}
			return { mode: 'eose', events: [] };
		});

		const res = await POST(
			makeEvent({ recipePubkey: AUTHOR_PK, recipeDTag: 'path-b-pantry-fast' })
		);
		expect(res.status).toBe(200);
		expect((await res.json()).scores.overall.score).toBe(9);
		expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
		expect(db.rows('rate_counts')).toHaveLength(0);
	});
});
