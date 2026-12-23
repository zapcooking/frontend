/**
 * The word filter and recipes. "Naked & Famous" is a cocktail: its title hid it,
 * and put its cook on the block list for everyone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/reads/orgLists.server', () => ({
	getOrgModeration: vi.fn(async () => ({ blockedPubkeys: [], hiddenEventIds: [], hiddenCoordinates: [] }))
}));

import { evaluateReadsContent, mergeReadsLists, naddrFromEvent } from './moderation';
import { DEFAULT_READS_MODERATION, type ReadsModerationLists } from './moderationConfig';
import { loadReadsModerationLists } from './moderation.server';
import { POST } from '../../routes/api/reads/moderation/hit/+server';
import { longformCard } from '$lib/landing/content';
import { emptyLandingData, moderateLandingData } from '$lib/landing/landingData.server';

const RECIPE = `
## Chef's notes

${'A favorite of ours, any night of the week. '.repeat(20)}

## Details

- ⏲️ Prep time: 5 min
- 🍳 Cook time: 2 min
- 🍽️ Servings: 1

## Ingredients

- 1oz mezcal
- 1oz lime juice

## Directions

1. Shake with ice
2. Strain into a glass
`;
const secret = generateSecretKey();
const cook = getPublicKey(secret);
const post = (title: string, content: string, tags: string[][] = []) =>
	finalizeEvent(
		{
			kind: 30023,
			created_at: 1_790_000_000,
			tags: [
				['d', title.toLowerCase()],
				['title', title],
				['image', 'https://image.nostr.build/a.jpg'],
				['t', 'zapcooking'],
				...tags
			],
			content
		},
		secret
	);
const cocktail = post('Naked & Famous', RECIPE);
const carbonara = post('Carbonara', RECIPE);
const article = post('Naked cooking photos', 'See more on my site. '.repeat(10));

afterEach(() => vi.unstubAllGlobals());

describe('the word filter leaves recipes alone', () => {
	for (const [field, recipe] of [
		['title', cocktail],
		['summary', post('Cocktail', RECIPE, [['summary', 'As naked as it gets']])],
		['hashtag', post('Cocktail', RECIPE, [['t', 'naked']])],
		['body', post('Cocktail', RECIPE.replace('A favorite', 'A naked favorite'))]
	] as const) {
		it(`in the ${field}`, () => {
			expect(evaluateReadsContent(recipe)).toEqual({ blocked: false });
		});
	}

	it('but still catches an article with the same word, recipe hashtag or not', () => {
		expect(evaluateReadsContent(article)).toMatchObject({ reason: 'keyword', matchedTerm: 'naked', field: 'title' });
	});

	for (const [what, list, reason] of [
		['author', { blockedPubkeys: [cook] }, 'pubkey'],
		['post', { blockedEventIds: [cocktail.id] }, 'event'],
		['address', { blockedNaddrs: [naddrFromEvent(cocktail)!] }, 'naddr']
	] as [string, Partial<ReadsModerationLists>, string][]) {
		it(`and still blocks a recipe by ${what}`, () => {
			const lists = mergeReadsLists(DEFAULT_READS_MODERATION, list);
			expect(evaluateReadsContent(cocktail, lists)).toMatchObject({ blocked: true, reason });
		});
	}
});

describe('in the browser', () => {
	async function client() {
		vi.resetModules();
		const asked: string[] = [];
		vi.stubGlobal('fetch', async (url: string) => {
			asked.push(url);
			return new Response('{}', { status: 500 });
		});
		const { isBlockedFromReads } = await import('./moderationClient');
		return { isBlockedFromReads, reported: () => asked.filter((url) => url.endsWith('/hit')).length };
	}

	it("shows the recipe and the cook's others, and reports nothing", async () => {
		const { isBlockedFromReads, reported } = await client();
		expect([cocktail, carbonara].map((e) => isBlockedFromReads(e))).toEqual([false, false]);
		expect(reported()).toBe(0);
	});

	it('still hides an article, blocks its author and reports it', async () => {
		const { isBlockedFromReads, reported } = await client();
		expect([article, carbonara].map((e) => isBlockedFromReads(e))).toEqual([true, true]);
		expect(reported()).toBe(1);
	});
});

describe('on the server', () => {
	const hit = (event: unknown) =>
		POST({
			request: new Request('https://zap.cooking/api/reads/moderation/hit', {
				method: 'POST',
				body: JSON.stringify({ event, matchedTerm: 'naked', field: 'title' })
			}),
			getClientAddress: () => '127.0.0.1',
			platform: undefined
		} as unknown as Parameters<typeof POST>[0]);
	const blocked = async () => (await loadReadsModerationLists(null)).blockedPubkeys;

	it('refuses a report about a recipe, and blocks the author of an article', async () => {
		// An app still open from before this fix goes on sending these.
		expect((await hit(cocktail)).status).toBe(400);
		expect(await blocked()).not.toContain(cook);

		expect((await hit(article)).status).toBe(200);
		expect(await blocked()).toContain(cook);
	});
});

describe('on the landing page', () => {
	it('keeps a saved recipe card, whose text is cut before the ingredients', () => {
		const card = longformCard(cocktail)!;
		expect(card.moderationText).not.toContain('## Ingredients');
		const other = longformCard(article)!;
		const data = { ...emptyLandingData(1), newRecipes: [card, other] };
		expect(moderateLandingData(data, DEFAULT_READS_MODERATION, 1).newRecipes).toEqual([card]);
	});
});
