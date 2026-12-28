import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The recommendation surfaces, each with a configured entry and without:
 * the Fresh feed and its recipe box, Cheffy's meal-plan catalog, the recipe
 * mesh, Nourish's ranked recipes, the "More from this chef" rail, and the
 * cooks suggested at sign-up.
 * The /recipes and tag pages are in src/routes/heldOutRecipes.test.ts.
 */

const HELD_OUT = 'e'.repeat(64);
const COOK = 'c'.repeat(64);
const config = vi.hoisted(() => ({
  entries: [] as { pubkey: string; reason: string; since: string }[]
}));
vi.mock('$lib/discovery/config', async (importOriginal: () => Promise<unknown>) => ({
  ...((await importOriginal()) as typeof import('./config')),
  get DISCOVERY_EXCLUSIONS() {
    return config.entries;
  }
}));
vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/offlineStorage', () => ({
  offlineStorage: { getRecipes: async () => [], saveRecipeFromEvent: async () => {} }
}));
vi.mock('$lib/stores/cookbookStore', () => ({
  cookbookStore: { load: async () => {} },
  cookbookLists: {
    subscribe: (fn: (v: unknown[]) => void) => {
      fn([]);
      return () => {};
    }
  }
}));
vi.mock('$lib/myRecipesPack', () => ({ fetchMyAuthoredRecipeEvents: async () => [] }));
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => undefined }));

const ENTRY = [{ pubkey: HELD_OUT, reason: 'test entry', since: '2026-11-25' }];
const CONTENT =
  '## Details\n\n- ⏲️ Prep time: 10 min\n- 🍳 Cook time: 15 min\n- 🍽️ Servings: 2\n\n' +
  '## Ingredients\n\n- 1 salmon fillet\n- 1 cup rice\n\n## Directions\n\n1. Cook the rice.\n2. Sear the salmon.\n';

function recipeEvent(d: string, pubkey: string, created_at: number) {
  return {
    id: `${d}-${created_at}`.padEnd(64, '0'),
    pubkey,
    kind: 30023,
    created_at,
    content: CONTENT,
    sig: 's',
    tags: [
      ['d', d],
      ['title', `Recipe ${d}`],
      ['image', `https://image.nostr.build/${d}.jpg`],
      ['t', 'zapcooking']
    ]
  };
}

function configure(entries: typeof config.entries) {
  config.entries = entries;
  vi.resetModules();
}

beforeEach(() => configure([]));

describe('the Fresh feed recipe box', () => {
  const NOW = 2_000_000_000;
  const OLD = NOW - 30 * 86400;
  const events = [recipeEvent('archived', HELD_OUT, OLD), recipeEvent('pie', COOK, OLD)];

  it('never recommends a held-out author', async () => {
    configure(ENTRY);
    const { buildPool } = await import('$lib/freshFeed/recipeBox');
    expect(buildPool(events, NOW).map((e) => e.pubkey)).toEqual([COOK]);
  });

  it('recommends them again once the entry is removed', async () => {
    const { buildPool } = await import('$lib/freshFeed/recipeBox');
    expect(buildPool(events, NOW).map((e) => e.pubkey)).toEqual([HELD_OUT, COOK]);
  });
});

describe('the Fresh feed', () => {
  const NOW = 2_000_000_000;
  const ctx = { muteList: null, isHellthread: () => false, now: NOW };
  const archived = recipeEvent('archived', HELD_OUT, NOW - 60);

  it('leaves out recipes by a held-out author, in the feed and in topics', async () => {
    configure(ENTRY);
    const { passesFreshFilters, passesReaderFilters } = await import('$lib/freshFeed/posts');
    for (const passes of [passesFreshFilters, passesReaderFilters]) {
      expect(passes(archived, ctx)).toBe(false);
      expect(passes({ ...archived, kind: 35000 }, ctx)).toBe(false);
      expect(passes(recipeEvent('pie', COOK, NOW - 60), ctx)).toBe(true);
      // Recipe discovery only: an ordinary post of theirs isn't a recipe.
      expect(passes({ ...archived, kind: 1, tags: [] }, ctx)).toBe(true);
    }
  });

  it('shows them again once the entry is removed', async () => {
    const { passesFreshFilters } = await import('$lib/freshFeed/posts');
    expect(passesFreshFilters(archived, ctx)).toBe(true);
  });
});

/** A connected relay whose newest 200 recipes are the held-out author's, then one by a cook. */
async function connectMostlyHeldOut() {
  const { writable } = await import('svelte/store');
  const events = [
    ...Array.from({ length: 200 }, (_, i) => recipeEvent(`archived-${i}`, HELD_OUT, 1000 - i)),
    recipeEvent('pie', COOK, 1)
  ].map((e) => ({ ...e, author: { pubkey: e.pubkey } }));
  vi.doMock('$lib/nostr', () => ({
    ndkConnected: writable(true),
    ndk: writable({
      subscribe: () => {
        const handlers: Record<string, (e?: unknown) => void> = {};
        queueMicrotask(() => {
          events.forEach((e) => handlers.event?.(e));
          handlers.eose?.();
        });
        return {
          on: (name: string, fn: (e?: unknown) => void) => (handlers[name] = fn),
          stop: () => {}
        };
      }
    })
  }));
}

describe('cooks to follow at sign-up', () => {
  const suggested = async () => {
    await connectMostlyHeldOut();
    vi.doMock('$lib/profileCache', () => ({
      profileCacheManager: {
        getProfile: async () => ({ profile: { image: 'https://image.nostr.build/cook.jpg' } })
      }
    }));
    const { fetchPopularCooks } = await import('$lib/exploreUtils');
    return (await fetchPopularCooks(30)).map((c) => c.pubkey);
  };

  it('never suggests a held-out author', async () => {
    configure(ENTRY);
    expect(await suggested()).toEqual([COOK]);
  });

  it('suggests them again once the entry is removed', async () => {
    expect(await suggested()).toEqual([HELD_OUT, COOK]);
  });
});

describe('the recipe mesh', () => {
  const fetchMesh = async () => {
    await connectMostlyHeldOut();
    const { fetchMeshRecipes } = await import('$lib/mesh/meshData');
    return (await fetchMeshRecipes()).map((e) => e.pubkey);
  };

  it('reaches other cooks past more of a held-out author than it has room for', async () => {
    configure(ENTRY);
    expect(await fetchMesh()).toEqual([COOK]);
  });

  it('shows the author again once the entry is removed', async () => {
    expect(await fetchMesh()).toContain(HELD_OUT);
  });
});

describe("Nourish's ranked recipes", () => {
  const ranked = async () => {
    const { parseAnalyses } = await import('$lib/nourish/nourishDiscovery');
    const { NOURISH_SERVICE_PUBKEY } = await import('$lib/nourish/types');
    const score = { score: 8, label: 'High', reason: 'test' };
    return parseAnalyses(
      [HELD_OUT, COOK].map((pk) => ({
        ...recipeEvent(`nourish:30023:${pk}:dish`, NOURISH_SERVICE_PUBKEY, 5),
        kind: 30078,
        content: JSON.stringify({ gut: score, protein: score, realFood: score }),
        tags: [
          ['d', `nourish:30023:${pk}:dish`],
          ['a', `30023:${pk}:dish`]
        ]
      })) as never
    ).map((a) => a.recipePubkey);
  };

  it('leaves a held-out author out before the ranking is cut short', async () => {
    configure(ENTRY);
    expect(await ranked()).toEqual([COOK]);
  });

  it('ranks them again once the entry is removed', async () => {
    expect(await ranked()).toEqual([HELD_OUT, COOK]);
  });
});

describe("Cheffy's meal-plan catalog", () => {
  function fakeNdk() {
    return {
      subscribe: () => {
        const handlers: Record<string, (e?: unknown) => void> = {};
        queueMicrotask(() => {
          handlers.event?.(recipeEvent('archived', HELD_OUT, 2));
          handlers.event?.(recipeEvent('pie', COOK, 1));
          handlers.eose?.();
        });
        return {
          on: (name: string, fn: (e?: unknown) => void) => (handlers[name] = fn),
          stop: () => {}
        };
      }
    };
  }
  const discover = async () => {
    const { discoverRecipesForPlanning } = await import('$lib/services/recipeDiscoveryService');
    const found = await discoverRecipesForPlanning({
      ndk: fakeNdk() as never,
      pubkey: 'f'.repeat(64),
      source: 'explore'
    });
    return found.map((r) => r.a);
  };

  it('never offers a held-out author from the public catalog', async () => {
    configure(ENTRY);
    expect(await discover()).toEqual([`30023:${COOK}:pie`]);
  });

  it('offers them again once the entry is removed', async () => {
    expect(await discover()).toEqual([`30023:${HELD_OUT}:archived`, `30023:${COOK}:pie`]);
  });
});

describe('the "More from this chef" rail', () => {
  function fakeNdk() {
    const fetchEvents = vi.fn(
      async (filter: { authors: string[] }) =>
        new Set([
          recipeEvent('one', filter.authors[0], 2),
          recipeEvent('two', filter.authors[0], 1)
        ])
    );
    return { fetchEvents };
  }

  it('does not lead on to a held-out author’s catalog, and does not even fetch it', async () => {
    configure(ENTRY);
    const { fetchAuthorContent } = await import('$lib/authorContent');
    const ndk = fakeNdk();
    expect(await fetchAuthorContent(ndk as never, HELD_OUT)).toEqual({ recipes: [], articles: [] });
    expect(ndk.fetchEvents).not.toHaveBeenCalled();
    // Other authors' rails are unaffected.
    expect((await fetchAuthorContent(ndk as never, COOK)).recipes).toHaveLength(2);
  });

  it('shows the rail again once the entry is removed', async () => {
    const { fetchAuthorContent } = await import('$lib/authorContent');
    const split = await fetchAuthorContent(fakeNdk() as never, HELD_OUT);
    expect(split.recipes.map((r) => r.title)).toEqual(['Recipe one', 'Recipe two']);
  });
});
