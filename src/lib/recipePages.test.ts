/**
 * Pages of /recipes: real NDK against a small relay in memory, with a browser
 * cache that gives back an old saved recipe, as NDK's does on a second visit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import NDK, { NDKEvent, type NDKFilter, type NDKSubscription } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { fetchRecipePage, RECIPE_PAGE_OPTIONS, RECIPE_PAGE_TIMEOUT_MS } from './recipePages';

const secret = generateSecretKey();
const NEWEST = 1_760_000_000;
/** Newest first: recipe 0 is the newest, recipe 299 the oldest. */
const recipes = Array.from({ length: 300 }, (_, i) =>
  finalizeEvent(
    {
      kind: 30023,
      created_at: NEWEST - i,
      tags: [
        ['d', `dish-${i}`],
        ['t', 'zapcooking']
      ],
      content: ''
    },
    secret
  )
);
const recipeFilter: NDKFilter = { kinds: [30023], '#t': ['zapcooking'] };

/** 'normal', 'silent' (connected, never answers) or 'stalls' (never says it has finished). */
let mode: 'normal' | 'silent' | 'stalls';

class RelaySocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: () => void;
  constructor() {
    setImmediate(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text: string) {
    const [type, id, ...filters] = JSON.parse(text);
    if (type !== 'REQ' || mode === 'silent') return;
    setImmediate(() => {
      for (const f of filters) {
        recipes
          .filter((e) => f.until === undefined || e.created_at <= f.until)
          .slice(0, f.limit)
          .forEach((e) => this.reply(['EVENT', id, e]));
      }
      if (mode === 'normal') this.reply(['EOSE', id]);
    });
  }
  reply(message: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setImmediate(() => this.onclose?.());
  }
}

let ndk: NDK;
beforeEach(async () => {
  mode = 'normal';
  vi.stubGlobal('WebSocket', RelaySocket);
  ndk = new NDK({
    explicitRelayUrls: ['ws://relay.test'],
    cacheAdapter: {
      locking: true,
      query: async (sub: NDKSubscription) => {
        const old = recipes[299];
        const until = sub.filter.until;
        if (until !== undefined && old.created_at > until) return;
        sub.eventReceived(new NDKEvent(ndk, old), undefined, true);
      },
      setEvent: async () => {}
    } as any
  });
  void ndk.connect();
  await vi.waitFor(() => expect(ndk.pool.connectedRelays()).toHaveLength(1));
});
afterEach(() => {
  vi.useRealTimers();
  for (const relay of ndk.pool.relays.values()) relay.disconnect();
  vi.unstubAllGlobals();
});

const dish = (e: NDKEvent) => Number(e.tagValue('d')!.slice(5));

describe('an old recipe saved in this browser', () => {
  it('does not make the list skip the ones before it', async () => {
    const got: number[] = [];
    let oldest = Infinity;
    const take = (e: NDKEvent) => {
      got.push(dish(e));
      oldest = Math.min(oldest, e.created_at!);
    };
    // The first page, asked for the way /recipes does it.
    await new Promise<void>((resolve) => {
      const sub = ndk.subscribe({ ...recipeFilter, limit: 100 }, RECIPE_PAGE_OPTIONS);
      sub.on('event', take);
      sub.on('eose', () => resolve());
    });
    expect(got).toHaveLength(100);
    // Then page after page, each from below the oldest one received.
    for (let before = -1; got.length > before;) {
      before = got.length;
      await fetchRecipePage(ndk, { ...recipeFilter, limit: 50, until: oldest - 1 }, take);
    }
    expect(got).toEqual(recipes.map((_, i) => i));
  });
});

describe('knowing whether there is anything older', () => {
  const older = (until: number, got: number[] = []) =>
    fetchRecipePage(ndk, { ...recipeFilter, limit: 50, until }, (e) => got.push(dish(e)));

  /** Lets the page time run out, and checks it didn't give up before that. */
  async function timeOut(work: Promise<boolean>) {
    let settled = false;
    void work.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(RECIPE_PAGE_TIMEOUT_MS - 1);
    // Let anything the relay sent arrive.
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    return work;
  }
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('is true when the relay says it has nothing older', async () => {
    const got: number[] = [];
    expect(await older(NEWEST - 1000, got)).toBe(true);
    expect(got).toEqual([]);
  });

  it('is false when the relay never answers', async () => {
    mode = 'silent';
    fakeTimers();
    expect(await timeOut(older(NEWEST - 100))).toBe(false);
  });

  it('is false, but keeps what came, when the relay never says it has finished', async () => {
    mode = 'stalls';
    fakeTimers();
    const got: number[] = [];
    expect(await timeOut(older(NEWEST - 100, got))).toBe(false);
    expect(got).toHaveLength(50);
  });
});

/** A `.svelte` page can't be loaded in these tests, so check how it uses this. */
describe('/recipes', () => {
  const page = readFileSync('src/routes/recipes/+page.svelte', 'utf8');

  it('asks for every page from relays only', () => {
    const asked = [...page.matchAll(/\$ndk\.subscribe\(([^)]*)\)/g)].map((m) => m[1]);
    expect(asked).toEqual(['filter, RECIPE_PAGE_OPTIONS']);
    expect(page).toContain('await fetchRecipePage($ndk,');
  });

  it('only calls the list finished when the relays answered', () => {
    expect(page.match(/exhausted = true/g)).toHaveLength(1);
    expect(page).toMatch(/if \(answered\) \{\s*exhausted = true;/);
  });
});
