import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FEED_RELAY,
  LIMITS,
  RECIPE_POOL,
  RECIPE_POOL_PER_COOK,
  __resetLandingMemo,
  buildLandingData
} from './landingData.server';
import { BACKDATED_AFTER_SECONDS, isBackdated } from './content';
import { FakeWebSocket, ev, pk, relay, relays, testVerify } from './fakeRelay.testutil';
import type { NostrEvent } from '$lib/relayCollect';

/** Explore's new recipes when cooks bring in many recipes from their blogs at once. */

const NOW = 1_800_000_000;
const DAY = 86400;

function recipe(d: string, author: string, posted: number, published: number | null = posted) {
  return ev({
    kind: 30023,
    pubkey: author,
    created_at: posted,
    tags: [
      ['d', d],
      ['title', `Recipe ${d}`],
      ['image', `https://image.nostr.build/${d}.jpg`],
      ['t', 'zapcooking'],
      ...(published === null ? [] : [['published_at', String(published)]])
    ]
  });
}

/** Twelve cooks with one recipe each, from 1 to 34 days old. */
const ORDINARY = [...'0123456789ab'].map((c, i) =>
  recipe(`cook-${c}`, pk(c), NOW - (1 + i * 3) * DAY)
);
/** Fifty recipes by each of five cooks, all posted in the last hour. */
const imports = (first: (i: number) => number) =>
  [...'cdef'].concat('0').flatMap((c, cook) =>
    Array.from({ length: 50 }, (_, i) => {
      const n = cook * 50 + i;
      return recipe(`blog-${c}-${i}`, pk(c), NOW - 60 - n, first(n));
    })
  );

const build = (events: NostrEvent[]) => {
  relays.clear();
  __resetLandingMemo();
  relay(FEED_RELAY, events);
  return buildLandingData({
    now: () => NOW,
    verify: testVerify,
    fetchNip11: async () => null,
    timeoutMs: 150
  });
};

beforeEach(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
});
afterEach(() => {
  delete (globalThis as { WebSocket?: unknown }).WebSocket;
});

describe('Explore after 250 recipes come in from five blogs', () => {
  it('has the same recipes as before when they have old dates', async () => {
    const before = await build(ORDINARY);
    expect(before.newRecipes).toHaveLength(LIMITS.newRecipes);
    // From just over two weeks ago to seven years ago.
    const after = await build([...ORDINARY, ...imports((n) => NOW - (15 + n * 10) * DAY)]);
    for (const section of ['cover', 'picks', 'newRecipes', 'recipePool'] as const)
      expect(after[section]).toEqual(before[section]);
  });

  it('keeps room for other cooks when they have new dates', async () => {
    const { newRecipes, recipePool } = await build([...ORDINARY, ...imports((n) => NOW - 60 - n)]);
    const cooks = newRecipes.map((c) => c.author.pubkey);
    expect(cooks).toHaveLength(LIMITS.newRecipes);
    expect(new Set(cooks).size).toBe(cooks.length);
    // The pool goes out with the page, so it stays small however much was read.
    expect(recipePool!.length).toBeLessThanOrEqual(RECIPE_POOL);
    for (const cook of cooks)
      expect(recipePool!.filter((c) => c.author.pubkey === cook).length).toBeLessThanOrEqual(
        RECIPE_POOL_PER_COOK
      );
  });
});

describe('isBackdated', () => {
  const posted = NOW - 100 * DAY;
  it('counts from the day it was posted, not from today', () => {
    expect(isBackdated(recipe('a', pk('1'), posted))).toBe(false);
    expect(isBackdated(recipe('a', pk('1'), posted, posted - BACKDATED_AFTER_SECONDS))).toBe(false);
    expect(isBackdated(recipe('a', pk('1'), posted, posted - BACKDATED_AFTER_SECONDS - 1))).toBe(
      true
    );
  });
  it('reads milliseconds, and leaves missing, odd and future dates alone', () => {
    expect(isBackdated(recipe('a', pk('1'), posted, (posted - 90 * DAY) * 1000))).toBe(true);
    for (const date of [null, NaN, 0, -5, posted + DAY])
      expect(isBackdated(recipe('a', pk('1'), posted, date))).toBe(false);
  });
});
