import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	FEED_RELAY,
	FREE_WINDOW_SECONDS,
	FRESH_FOR_MS,
	LIST_RELAYS,
	PROFILE_RELAYS,
	HERO_FALLBACK_RELAYS,
	SINCE_PAD_SECONDS,
	__resetLandingMemo,
	buildLandingData,
	emptyLandingData,
	getLandingData,
	mergeWithLastGood,
	moderateLandingData,
	pinCoverPool,
	parseNip11Topics,
	type CacheLike,
	type LandingData
} from './landingData.server';
import { ORG_PUBKEY } from './curation';
import { EDITORIAL_EDITION_SECONDS } from './editorialConfig';
import { FakeWebSocket, ev, pk, relay, relays, testVerify } from './fakeRelay.testutil';

const NOW = 1_800_000_000;
const IMG = (n: string) => `https://image.nostr.build/${n}.jpg`;
const SLOW_IMG = 'https://example.org/slow.jpg';
const COOK = pk('c');
const WRITER = pk('d');
const OUTSIDER = pk('b'); // an author the feed relay doesn't store

const nip11 = {
	topics: {
		featured_topics: [{ slug: 'baking', label: 'Baking' }],
		parents: [
			{ slug: 'baking', name: 'Baking', count_14d: 46, topics: [{ slug: 'kimchi', name: 'Kimchi', count_14d: 1 }] }
		]
	}
};

function recipe(d: string, author: string, image: string, published: number) {
	return ev({
		kind: 30023,
		pubkey: author,
		created_at: published,
		tags: [['d', d], ['title', `Recipe ${d}`], ['image', image], ['t', 'zapcooking'], ['published_at', String(published)]]
	});
}
function article(d: string, author: string, extra: string[][] = []) {
	return ev({
		kind: 30023,
		pubkey: author,
		created_at: NOW - 5000,
		tags: [['d', d], ['title', `Read ${d}`], ['image', IMG(d)], ...(!extra.length ? [['t', 'food']] : []), ...extra]
	});
}
function orgList(kind: number, d: string, tags: string[][], over: { pubkey?: string; sig?: string } = {}) {
	return ev({ kind, pubkey: over.pubkey ?? ORG_PUBKEY, sig: over.sig ?? 'valid', created_at: NOW - 100, tags: [['d', d], ...tags] });
}
const profile = (who: string, name: string) => ev({ kind: 0, pubkey: who, content: JSON.stringify({ name, picture: IMG(name) }) });

function seed() {
	const feed = relay(FEED_RELAY, [
		ev({ kind: 1, pubkey: pk('1'), created_at: NOW - 60, content: `Bread ${IMG('n1')}`, tags: [['topic', 'baking']] }),
		ev({ kind: 1, pubkey: pk('1'), created_at: NOW - 70, content: `Same author ${IMG('n2')}` }),
		ev({ kind: 1, pubkey: pk('2'), created_at: NOW - 80, content: 'no photo' }),
		ev({ kind: 1, pubkey: pk('3'), created_at: NOW - FREE_WINDOW_SECONDS - 10, content: `Too old ${IMG('old')}` }),
		recipe('newest', pk('4'), IMG('r1'), NOW - 1000),
		recipe('older', pk('5'), IMG('r2'), NOW - 2000),
		recipe('editors-cover', COOK, IMG('cover'), NOW - 900_000),
		recipe('slow-photo', COOK, SLOW_IMG, NOW - 800_000),
		article('trusted-read', WRITER),
		article('food-fallback', pk('6'), [['t', 'sourdough']]),
		article('off-topic-fallback', pk('7'), [['t', 'politics']])
	]);
	const lists = [
		orgList(30004, 'explore-hero', [['a', `30023:${COOK}:slow-photo`], ['a', `30023:${COOK}:editors-cover`]]),
		orgList(30004, 'explore-reads', [['a', `30023:${OUTSIDER}:outside-read`], ['a', `30023:${WRITER}:trusted-read`]]),
		orgList(30015, 'explore-topics', [['t', 'baking'], ['t', 'kimchi']]),
		orgList(30000, 'feed-foodies', [['p', COOK], ['p', WRITER], ['p', pk('9')]]),
		// An impostor's list with the same d-tag never wins.
		orgList(30004, 'explore-hero', [['a', `30023:${pk('4')}:newest`]], { pubkey: pk('e') })
	];
	// primal is a list, reads and profile relay at once.
	expect(LIST_RELAYS[0]).toBe(HERO_FALLBACK_RELAYS[0]);
	expect(PROFILE_RELAYS[1]).toBe(HERO_FALLBACK_RELAYS[0]);
	relay(LIST_RELAYS[0], [...lists, article('outside-read', OUTSIDER), profile(pk('4'), 'Four')]);
	relay(LIST_RELAYS[1], [], 'down');
	relay(LIST_RELAYS[2], [], 'hang');
	relay(PROFILE_RELAYS[0], [profile(COOK, 'Cook'), profile(WRITER, 'Writer')]);
	for (const url of new Set([...HERO_FALLBACK_RELAYS, ...LIST_RELAYS, ...PROFILE_RELAYS])) if (!relays.has(url)) relay(url, [], 'down');
	return feed;
}

const deps = {
	now: () => NOW,
	verify: testVerify,
	fetchNip11: async () => nip11,
	timeoutMs: 150
};

beforeEach(() => {
	relays.clear();
	__resetLandingMemo();
	(globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
});
afterEach(() => {
	delete (globalThis as { WebSocket?: unknown }).WebSocket;
});

describe('buildLandingData', () => {
	it('builds every section from the feed relay, NIP-11 and public relays', async () => {
		seed();
		const d = await buildLandingData(deps);

		// D14: the editor's first pick has a slow photo, so the next one is the cover.
		expect(d.cover?.title).toBe('Recipe editors-cover');
		expect(d.cover?.author.name).toBe('Cook');
		// Picks: the demoted slow photo, then the newest recipe fills the second slot.
		expect(d.picks.map((c) => c.title)).toEqual(['Recipe slow-photo', 'Recipe newest']);

		// Fresh: photos only, one per author, inside the window.
		expect(d.fresh.map((c) => c.text)).toEqual(['Bread']);

		// New recipes: newest first, without the cover/picks.
		expect(d.newRecipes.map((c) => c.title)).toEqual(['Recipe older']);

		// Topics: list order; counts under 5 hidden; tiles without a photo dropped.
		expect(d.topics).toEqual([{ slug: 'baking', name: 'Baking', count: 46, image: IMG('n1'), href: '/tag/baking' }]);

		// Cooks: list order, only those with a profile.
		expect(d.cooks.map((c) => c.name)).toEqual(['Cook', 'Writer']);

		// Reads: curated first (feed relay only; the outsider's article, on public relays only, is
		// skipped), then the newest food long-form from the last 90 days.
		expect(d.reads.map((c) => c.title)).toEqual(['Read trusted-read', 'Read food-fallback']);
	});

	it('asks the feed relay for Fresh from a minute inside its window (no AUTH-grace stall)', async () => {
		const feed = seed();
		await buildLandingData(deps);
		const fresh = feed.reqs.find((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(1) && !f.search);
		// The relay's floor is now − 14 d; a `since` a second older stalls 1 s.
		expect(SINCE_PAD_SECONDS).toBe(60);
		expect(fresh?.since).toBe(NOW - 14 * 86400 + 60);
		const topic = feed.reqs.find((f) => f.search === 'topic:baking');
		expect(topic?.since).toBe(NOW - 14 * 86400 + 60);
		expect(topic?.limit).toBe(8);
	});

	it('ignores lists that fail verification and falls back (featured topics, newest recipes)', async () => {
		seed();
		relay(LIST_RELAYS[0], [
			profile(pk('4'), 'Four'),
			orgList(30004, 'explore-hero', [['a', `30023:${COOK}:editors-cover`]], { sig: 'forged' }),
			orgList(30015, 'explore-topics', [['t', 'kimchi']], { sig: 'forged' }),
			orgList(30000, 'feed-foodies', [['p', COOK]], { sig: 'forged' })
		]);
		const d = await buildLandingData(deps);
		expect(d.cover?.title).toBe('Recipe newest');
		expect(d.topics.map((t) => t.slug)).toEqual(['baking']); // NIP-11 featured
		expect(d.cooks).toEqual([]);
	});

	it('without a reads list: food articles from the last 90 days, shown only when 2 qualify', async () => {
		const feed = seed();
		relay(LIST_RELAYS[0], []);
		const untagged = feed.events.find((event) => event.tags.some((tag) => tag[0] === 'd' && tag[1] === 'trusted-read'))!;
		untagged.tags = untagged.tags.filter((tag) => tag[0] !== 't');
		// One qualifies (the bitcoin/politics one has no food tag): no section, no padding.
		expect((await buildLandingData(deps)).reads).toEqual([]);

		feed.events.push(
			article('second-food', pk('8'), [['t', 'fermentation']]),
			// Published 100 days ago, edited last week: outside the window.
			ev({
				kind: 30023,
				pubkey: pk('9'),
				created_at: NOW - 7 * 86400,
				tags: [['d', 'old-food'], ['title', 'Read old-food'], ['image', IMG('old')], ['t', 'food'], ['published_at', String(NOW - 100 * 86400)]]
			}),
			// A recipe-type article (with a food tag too) has its own section.
			{ ...recipe('recipe-not-read', pk('a'), IMG('rr'), NOW - 3000), tags: [['d', 'recipe-not-read'], ['title', 'Read recipe-not-read'], ['image', IMG('rr')], ['t', 'zapcooking'], ['t', 'food']] }
		);
		const d = await buildLandingData(deps);
		expect(d.reads.map((c) => c.title).sort()).toEqual(['Read food-fallback', 'Read second-food']);
		expect(d.settled).toContain('reads');
	});

	it('one curated read and nothing else qualifying: the curated one alone', async () => {
		seed();
		relay(LIST_RELAYS[0], [orgList(30004, 'explore-reads', [['a', `30023:${WRITER}:trusted-read`]])]);
		const feed = relays.get(FEED_RELAY)!;
		feed.events = feed.events.filter((e) => !e.tags.some((t) => t[0] === 'd' && t[1] === 'food-fallback'));
		const d = await buildLandingData(deps);
		expect(d.reads.map((c) => c.title)).toEqual(['Read trusted-read']);
	});

	it('an article by an author outside the trust set never renders, even when curated', async () => {
		seed();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// The outsider's article is on every public relay, and is the only curated read.
		for (const url of HERO_FALLBACK_RELAYS) relay(url, [article('outside-read', OUTSIDER)]);
		relay(LIST_RELAYS[0], [orgList(30004, 'explore-reads', [['a', `30023:${OUTSIDER}:outside-read`]])]);
		const d = await buildLandingData(deps);
		expect(d.reads.map((c: { title: string }) => c.title)).not.toContain('Read outside-read');
		expect(warn.mock.calls.some((c: unknown[]) => String(c[0]).includes(`explore-reads: skipped 30023:${OUTSIDER}:outside-read`))).toBe(true);
		warn.mockRestore();
	});

	it('a curated hero recipe the feed relay lacks still comes from a public relay', async () => {
		seed();
		const outsideRecipe = recipe('outside-cover', OUTSIDER, IMG('oc'), NOW - 5000);
		relay(LIST_RELAYS[0], [
			orgList(30004, 'explore-hero', [['a', `30023:${OUTSIDER}:outside-cover`]]),
			outsideRecipe
		]);
		const d = await buildLandingData(deps);
		expect(d.cover?.title).toBe('Recipe outside-cover');
	});

	it('profiles merge across relays; the newest kind 0 per pubkey wins, whichever relay sent it', async () => {
		seed();
		const older = ev({ kind: 0, pubkey: COOK, created_at: NOW - 900, content: JSON.stringify({ name: 'Old name' }) });
		const newer = ev({ kind: 0, pubkey: COOK, created_at: NOW - 100, content: JSON.stringify({ name: 'New name' }) });
		// purplepag.es answers with the newer one, primal with the older one, and vice versa.
		for (const [first, second] of [[newer, older], [older, newer]]) {
			relay(PROFILE_RELAYS[0], [first, profile(WRITER, 'Writer')]);
			const primal = relays.get(PROFILE_RELAYS[1])!;
			primal.events = [...primal.events.filter((e) => e.kind !== 0 || e.pubkey !== COOK), second];
			const d = await buildLandingData(deps);
			expect(d.cooks.find((c) => c.pubkey === COOK)?.name).toBe('New name');
			expect(d.cooks.find((c) => c.pubkey === WRITER)?.name).toBe('Writer');
		}
	});

	it('applies reads moderation to curated and fallback articles', async () => {
		seed();
		const d = await buildLandingData({
			...deps,
			moderation: { blockedPubkeys: [OUTSIDER], blockedEventIds: [], blockedNaddrs: [], denylist: [] }
		});
		expect(d.reads.map((c) => c.title)).toEqual(['Read trusted-read', 'Read food-fallback']);
	});

	it('comes back empty, without throwing, when every relay is down', async () => {
		for (const url of [FEED_RELAY, ...LIST_RELAYS, ...HERO_FALLBACK_RELAYS, ...PROFILE_RELAYS]) relay(url, [], 'down');
		const d = await buildLandingData({ ...deps, fetchNip11: async () => null });
		expect(d).toEqual({ ...emptyLandingData(NOW), settled: [] });
	});
});

describe('parseNip11Topics', () => {
	it('treats malformed topic entries as missing data, never throws', () => {
		const t = parseNip11Topics({
			topics: {
				featured_topics: [null, { slug: 'coffee', label: 'Coffee' }, 7],
				parents: [null, 'x', [], { slug: 'baking', name: 'Baking', count_14d: 46, topics: [null, { slug: 'bread', count_14d: 19 }, 3] }]
			}
		});
		expect(t?.featured.map((f) => f.slug)).toEqual(['coffee']);
		expect([...t!.bySlug.keys()]).toEqual(['baking', 'bread']);
		expect(parseNip11Topics({ topics: null })).toBeNull();
		expect(parseNip11Topics(null)).toBeNull();
	});
});

describe('last good data', () => {
	const good: LandingData = {
		...emptyLandingData(1),
		cover: {
			type: 'recipe',
			coordinate: 'c',
			href: '/recipe/x',
			title: 'Old cover',
			image: IMG('c'),
			author: { pubkey: pk('a') },
			publishedAt: 1
		},
		fresh: [{ id: 'f', href: '/note1', text: 'Bread', image: IMG('f'), author: { pubkey: pk('a') }, createdAt: 1 }]
	};

	it('a section that comes back empty keeps its last good version', () => {
		const next = { ...emptyLandingData(2), topics: [{ slug: 's', name: 'S', count: null, image: IMG('s'), href: '/feed' }] };
		const { data, stale } = mergeWithLastGood(next, good);
		expect(data.cover?.title).toBe('Old cover');
		expect(data.fresh).toEqual(good.fresh);
		expect(data.topics).toEqual(next.topics);
		expect(stale.sort()).toEqual(['cover', 'fresh']);
	});

	it('an empty reads section the relay answered in full stays hidden (no last-good revival)', () => {
		const lastWithReads = { ...good, reads: [good.cover!] };
		const settledEmpty = { ...emptyLandingData(2), settled: ['reads' as const] };
		expect(mergeWithLastGood(settledEmpty, lastWithReads).data.reads).toEqual([]);
		// An unanswered reads query (relay down) does fall back.
		expect(mergeWithLastGood(emptyLandingData(2), lastWithReads).data.reads).toEqual(lastWithReads.reads);
	});

	it('holds approved candidates stable within the configured day, then admits newly resolved candidates', () => {
		const first = longformCardForTest('a');
		const late = longformCardForTest('b');
		const coverList = { version: 1, coordinates: [first.coordinate, late.coordinate] };
		const last = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS), coverPool: [first], coverList };
		const refreshed = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS + 120), coverPool: [first, late], coverList };
		expect(mergeWithLastGood(refreshed, last).data.coverPool).toEqual([first]);
		expect(mergeWithLastGood({ ...refreshed, builtAt: EDITORIAL_EDITION_SECONDS * 2 }, last).data.coverPool).toEqual([first, late]);
	});

	it('pins the new bucket before stale-while-revalidate can alter its candidate selection', () => {
		const first = longformCardForTest('a');
		const resolvedPreviously = longformCardForTest('b');
		const resolvedThisBucket = longformCardForTest('c');
		const coverList = { version: 1, coordinates: [first.coordinate, resolvedPreviously.coordinate, resolvedThisBucket.coordinate] };
		const previous = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS * 2 - 200), coverPoolBucket: 1, coverList, coverPool: [first], recipePool: [first, resolvedPreviously] };
		const pinned = pinCoverPool(previous, EDITORIAL_EDITION_SECONDS * 2);
		expect(pinned.coverPool).toEqual([first, resolvedPreviously]);
		const background = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS * 2 + 1), coverList, coverPool: [first, resolvedPreviously, resolvedThisBucket], recipePool: [first, resolvedPreviously, resolvedThisBucket] };
		const merged = mergeWithLastGood(background, pinned).data;
		expect(merged.coverPool).toEqual(pinned.coverPool);
		expect(pinCoverPool(merged, EDITORIAL_EDITION_SECONDS * 3).coverPool).toEqual([first, resolvedPreviously, resolvedThisBucket]);
	});

	it('distinguishes an editorial removal from a relay outage and respects new overrides immediately', () => {
		const first = longformCardForTest('a');
		const replacement = longformCardForTest('b');
		const last = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS), coverPool: [first], coverList: { version: 1, coordinates: [first.coordinate] } };
		expect(mergeWithLastGood(emptyLandingData(EDITORIAL_EDITION_SECONDS + 120), last).data.coverPool).toEqual([first]);
		const removed = { ...emptyLandingData(EDITORIAL_EDITION_SECONDS + 120), coverList: { version: 2, coordinates: [] } };
		expect(mergeWithLastGood(removed, last).data.coverPool).toEqual([]);
		const changed = { ...removed, coverPool: [replacement], coverList: { version: 2, coordinates: [replacement.coordinate] } };
		expect(mergeWithLastGood(changed, last).data.coverPool).toEqual([replacement]);
	});

	it('rechecks last-good approved recipes against current moderation', () => {
		const card = longformCardForTest('a');
		const cached = { ...emptyLandingData(1), cover: card, coverPool: [card], recipePool: [card], newRecipes: [card] };
		const result = moderateLandingData(cached, { blockedPubkeys: [pk('a')], blockedEventIds: [], blockedNaddrs: [], denylist: [] });
		expect(result.coverPool).toEqual([]);
		expect(result.recipePool).toEqual([]);
		expect(result.cover).toBeNull();
		expect(result.newRecipes).toEqual([]);
	});

	function longformCardForTest(suffix: string) {
		return { ...good.cover!, coordinate: `30023:${pk(suffix)}:dish`, author: { pubkey: pk(suffix) } };
	}

	function memCache(): CacheLike & { store: Map<string, string> } {
		const store = new Map<string, string>();
		return {
			store,
			async match(req) {
				const v = store.get(req.url);
				return v === undefined ? undefined : new Response(v);
			},
			async put(req, res) {
				store.set(req.url, await res.text());
			}
		};
	}

	it('serves fresh cache without building, stale cache while refreshing, last good on failure', async () => {
		const cache = memCache();
		let clock = 1_000_000;
		const build = vi.fn(async () => ({ ...emptyLandingData(5), fresh: good.fresh }));
		const waits: Promise<unknown>[] = [];
		const get = () => getLandingData({ cache, build, clock: () => clock, waitUntil: (p) => waits.push(p) });

		// Nothing stored: one blocking build.
		expect((await get()).fresh).toEqual(good.fresh);
		expect(build).toHaveBeenCalledTimes(1);

		// Fresh: no build (memo, then cache in a new isolate).
		clock += FRESH_FOR_MS - 1;
		await get();
		__resetLandingMemo();
		await get();
		expect(build).toHaveBeenCalledTimes(1);

		// Stale: served at once, refreshed in the background.
		clock += 10;
		build.mockImplementationOnce(async () => {
			throw new Error('relays down');
		});
		const stale = await get();
		expect(stale.fresh).toEqual(good.fresh);
		await Promise.all(waits);
		expect(build).toHaveBeenCalledTimes(2);

		// The failed refresh didn't replace the last good data.
		__resetLandingMemo();
		expect((await get()).fresh).toEqual(good.fresh);
	});

	it('first load: works for the next visitor when the first one leaves', async () => {
		// Cloudflare drops a visitor's work when they leave: it never finishes or fails.
		const clock = () => 1_000_000;
		void getLandingData({ clock, build: () => new Promise(() => {}) });
		const d = await getLandingData({ clock, build: async () => ({ ...emptyLandingData(5), fresh: good.fresh }) });
		expect(d.fresh).toEqual(good.fresh);
	});

	it('first load: one that comes back partly empty does not undo one that worked', async () => {
		const clock = () => 1_000_000;
		let finish = (_: LandingData) => {};
		const partly = getLandingData({ clock, build: () => new Promise((yes) => (finish = yes)) });
		await getLandingData({ clock, build: async () => ({ ...emptyLandingData(5), fresh: good.fresh }) });
		finish({ ...emptyLandingData(5), reads: good.reads });
		expect((await partly).fresh).toEqual(good.fresh);
		const next = await getLandingData({ clock });
		expect(next.fresh).toEqual(good.fresh);
		expect(next.reads).toEqual(good.reads);
	});

	it('refreshes once in the background, however many visitors come', async () => {
		let clock = 1_000_000;
		const build = vi.fn(async () => ({ ...emptyLandingData(5), fresh: good.fresh }));
		await getLandingData({ build, clock: () => clock });
		clock += FRESH_FOR_MS + 1;
		await Promise.all([1, 2, 3].map(() => getLandingData({ build, clock: () => clock })));
		expect(build).toHaveBeenCalledTimes(2);
	});

	it('never stores an empty build; with nothing stored it returns empty sections', async () => {
		const cache = memCache();
		const d = await getLandingData({ cache, build: async () => emptyLandingData(1), clock: () => 1 });
		expect(d).toEqual(emptyLandingData());
		expect(cache.store.size).toBe(0);
	});
});
