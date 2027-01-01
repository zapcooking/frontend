/**
 * Prompt-formatting checks for POST /api/nourish: verified recipe fields are
 * inserted literally into the scoring prompt without changing prompt length.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools';
import { createRateDatabase } from '../../../test/rateDatabase';
import { CORE_NOURISH_DIMENSIONS } from '$lib/nourish/scoreSheet';

const mocks = vi.hoisted(() => ({
	verifyNip98: vi.fn(),
	checkMembership: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/nourish';
const MEMBER = 'a'.repeat(64);
const AUTHOR_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 53);
const fetchMock = vi.fn();
let db: ReturnType<typeof createRateDatabase>;

class EmptyRelaySocket {
	static readonly OPEN = 1;
	readyState = 1;
	onopen: (() => void) | null = null;
	onmessage: ((msg: { data: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: (() => void) | null = null;
	constructor() {
		queueMicrotask(() => this.onopen?.());
	}
	send(raw: string) {
		const [type, subId] = JSON.parse(raw);
		if (type === 'REQ') {
			queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) }));
		}
	}
	close() {}
}

const validSheet = (() => {
	const base: Record<string, unknown> = {};
	for (const d of CORE_NOURISH_DIMENSIONS) {
		base[d] = { score: 7, label: 'Strong', reason: 'ok' };
	}
	return { ...base, summary: 'ok', improvements: [], ingredients: [] };
})();

function makeSignedRecipe(opts: {
	dTag: string;
	title: string;
	servings: string;
	tags: string[];
	ingredients: string[];
}) {
	return finalizeEvent(
		{
			kind: 30023,
			created_at: 1700000100,
			tags: [
				['d', opts.dTag],
				['title', opts.title],
				...opts.tags.map((t) => ['t', t])
			],
			content: [
				'## Details',
				`- 🍽️ Servings: ${opts.servings}`,
				'',
				'## Ingredients',
				...opts.ingredients.map((i) => `- ${i}`),
				'',
				'## Directions',
				'1. Simmer until tender.'
			].join('\n')
		},
		AUTHOR_SK
	);
}

function makeEvent(body: unknown) {
	return {
		request: new Request(ENDPOINT, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
			body: JSON.stringify(body)
		}),
		platform: {
			env: {
				OPENAI_API_KEY: 'test-key',
				MEMBERSHIP_ENABLED: 'true',
				RELAY_API_SECRET: 'relay-secret',
				SCHEDULER_DB: db
			}
		}
	} as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
	vi.stubEnv('DEV', false);
	vi.stubGlobal('fetch', fetchMock);
	vi.stubGlobal('WebSocket', EmptyRelaySocket);
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	db = createRateDatabase();
	fetchMock.mockReset().mockImplementation(
		async () =>
			new Response(
				JSON.stringify({ choices: [{ message: { content: JSON.stringify(validSheet) } }] }),
				{ status: 200 }
			)
	);
	mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
	mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('POST /api/nourish prompt text insertion', () => {
	it('inserts recipe fields literally without expanding outgoing prompt length', async () => {
		const plain = 'a'.repeat(200);
		const special = '$`'.repeat(100);

		const plainRecipe = makeSignedRecipe({
			dTag: 'plain-prompt-check',
			title: plain,
			servings: plain,
			tags: [plain],
			ingredients: [plain]
		});
		const specialRecipe = makeSignedRecipe({
			dTag: 'special-prompt-check',
			title: special,
			servings: special,
			tags: [special],
			ingredients: [special]
		});

		expect((await POST(makeEvent({ recipeEvent: plainRecipe }))).status).toBe(200);
		expect((await POST(makeEvent({ recipeEvent: specialRecipe }))).status).toBe(200);

		expect(fetchMock).toHaveBeenCalledTimes(2);
		const firstPrompt = String(
			JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).messages[0].content
		);
		const secondPrompt = String(
			JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body)).messages[0].content
		);

		expect(secondPrompt).toContain(special);
		expect(secondPrompt.length).toBe(firstPrompt.length);
	});

	it('does not re-expand placeholder tokens present in earlier fields', async () => {
		const literalTitle = 'Soup {{ingredients}}';
		const recipe = makeSignedRecipe({
			dTag: 'placeholder-check',
			title: literalTitle,
			servings: '2',
			tags: ['soup'],
			ingredients: ['1 cup lentils']
		});
		const res = await POST(makeEvent({ recipeEvent: recipe }));
		expect(res.status).toBe(200);

		const prompt = String(
			JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).messages[0].content
		);
		expect(prompt).toContain(`Title: ${literalTitle}`);
		expect(prompt.split('- 1 cup lentils').length - 1).toBe(1);
	});
});
