/**
 * Prompt-formatting checks for POST /api/nourish: recipe fields are inserted
 * literally into the scoring prompt without changing prompt length.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const fetchMock = vi.fn();
let db: ReturnType<typeof createRateDatabase>;

const validSheet = (() => {
	const base: Record<string, unknown> = {};
	for (const d of CORE_NOURISH_DIMENSIONS) {
		base[d] = { score: 7, label: 'Strong', reason: 'ok' };
	}
	return { ...base, summary: 'ok', improvements: [], ingredients: [] };
})();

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

		const plainRes = await POST(
			makeEvent({
				eventId: 'e'.repeat(64),
				title: plain,
				servings: plain,
				tags: [plain],
				ingredients: [plain]
			})
		);
		expect(plainRes.status).toBe(200);

		const specialRes = await POST(
			makeEvent({
				eventId: 'f'.repeat(64),
				title: special,
				servings: special,
				tags: [special],
				ingredients: [special]
			})
		);
		expect(specialRes.status).toBe(200);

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
		const res = await POST(
			makeEvent({
				eventId: 'd'.repeat(64),
				title: literalTitle,
				servings: '2',
				tags: ['soup'],
				ingredients: ['1 cup lentils']
			})
		);
		expect(res.status).toBe(200);

		const prompt = String(
			JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).messages[0].content
		);
		expect(prompt).toContain(`Title: ${literalTitle}`);
		expect(prompt.split('- 1 cup lentils').length - 1).toBe(1);
	});
});
