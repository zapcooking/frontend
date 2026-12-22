/**
 * Pages of /recipes: real NDK against small relays in memory, with a browser
 * cache that gives back an old saved recipe, as NDK's does on a second visit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import NDK, { NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import {
  RecipePager,
  recipesToShow,
  RECIPE_PAGE_TIMEOUT_MS,
  RELAY_REST_MS,
  type PageResult
} from './recipePages';

const secret = generateSecretKey();
const NEWEST = 1_760_000_000;
const recipe = (i: number, created_at = NEWEST - i * 60) =>
  finalizeEvent(
    {
      kind: 30023,
      created_at,
      tags: [
        ['d', `dish-${i}`],
        ['t', 'zapcooking']
      ],
      content: ''
    },
    secret
  );
/** Newest first: recipe 0 is the newest, recipe 299 the oldest. */
const recipes = Array.from({ length: 300 }, (_, i) => recipe(i));
const every = (n: number, offset = 0) => recipes.filter((_, i) => i % n === offset);
const recipeFilter = { kinds: [30023], '#t': ['zapcooking'] };

interface Relay {
  has: typeof recipes;
  /** 'silent' never answers, 'stalls' never says it has finished, 'refuses' closes the request. */
  mode?: 'silent' | 'stalls' | 'refuses' | 'ignores until';
  delay?: number;
  asked?: { until?: number; limit: number }[];
}
/** By address, as NDK connects to it. */
let relays: Record<string, Relay>;

class RelaySocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: () => void;
  constructor(private url: string) {
    setImmediate(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text: string) {
    const [type, id, filter] = JSON.parse(text);
    if (type !== 'REQ') return;
    const relay = relays[this.url];
    (relay.asked ??= []).push(filter);
    if (relay.mode === 'silent') return;
    const answer = () => {
      if (relay.mode === 'refuses')
        return this.reply(['CLOSED', id, 'auth-required: members only']);
      relay.has
        .filter((e) => relay.mode === 'ignores until' || e.created_at <= (filter.until ?? Infinity))
        .slice(0, filter.limit)
        .forEach((e) => this.reply(['EVENT', id, e]));
      if (relay.mode !== 'stalls') this.reply(['EOSE', id]);
    };
    if (relay.delay) setTimeout(answer, relay.delay);
    else setImmediate(answer);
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
async function connect(to: Record<string, Relay>, urls = Object.keys(to)) {
  relays = Object.fromEntries(Object.entries(to).map(([url, r]) => [`${url}/`, r]));
  ndk = new NDK({
    explicitRelayUrls: urls,
    cacheAdapter: {
      locking: true,
      query: async (sub: NDKSubscription) => {
        sub.eventReceived(new NDKEvent(ndk, recipes[299]), undefined, true);
      },
      setEvent: async () => {}
    } as unknown as NDK['cacheAdapter']
  });
  void ndk.connect();
  const count = Object.keys(to).length;
  await vi.waitFor(() => expect(ndk.pool.connectedRelays()).toHaveLength(count));
}
beforeEach(() => vi.stubGlobal('WebSocket', RelaySocket));
afterEach(() => {
  vi.useRealTimers();
  for (const relay of ndk?.pool.relays.values() ?? []) relay.disconnect();
  vi.unstubAllGlobals();
});

const dish = (e: { tags: string[][] }) => Number(e.tags.find((t) => t[0] === 'd')![1].slice(5));

/** Scrolls to the end the way /recipes does, and notes what it would show after each page. */
async function scroll(pager = new RecipePager(ndk, recipeFilter), pages = 60) {
  const got: NDKEvent[] = [];
  const shown: number[][] = [];
  let result: PageResult = 'more';
  for (let page = 0; page < pages && result === 'more'; page++) {
    result = await pager.next(page ? 50 : 100, (e) => got.push(e));
    const ready = got.filter((e) => e.created_at! >= pager.readyFrom);
    shown.push(ready.sort((a, b) => b.created_at! - a.created_at!).map(dish));
  }
  return { result, shown, all: shown.at(-1)!, pager, got };
}
const allDishes = recipes.map((_, i) => i);
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
/** Runs the clock until the work is done, and says how long it took. */
async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  let value: { is: T } | undefined;
  void work.then((is) => (value = { is }));
  while (!value) {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    if (!value) await vi.advanceTimersByTimeAsync(10);
  }
  return { value: value.is, ms: Date.now() - start };
}

describe('relays that hold different recipes', () => {
  /** b has few, so 100 of its recipes reach back much further than 100 of a's. */
  const different = () => ({
    'ws://a.test': { has: recipes.filter((_, i) => i % 3 !== 0) },
    'ws://b.test': { has: every(3) }
  });

  it('shows every recipe', async () => {
    await connect(different());
    const { result, all } = await scroll();
    expect(result).toBe('end');
    expect(all).toEqual(allDishes);
  });

  it('only ever adds below what is already shown', async () => {
    await connect(different());
    const { shown } = await scroll();
    expect(shown.length).toBeGreaterThan(3);
    for (let i = 1; i < shown.length; i++) {
      expect(shown[i].slice(0, shown[i - 1].length)).toEqual(shown[i - 1]);
    }
  });

  it('leaves a relay alone that has already sent a page beyond what is shown', async () => {
    await connect(different());
    await scroll(undefined, 2);
    expect(relays['ws://a.test/'].asked).toHaveLength(2);
    expect(relays['ws://b.test/'].asked).toHaveLength(1);
  });

  it('goes on from a saved first page', async () => {
    await connect(different());
    const { got } = await scroll(new RecipePager(ndk, recipeFilter, recipes[99].created_at));
    expect([...new Set(got.map(dish))].sort((a, b) => a - b)).toEqual(allDishes.slice(99));
  });
});

describe('one quick relay, and the others 4 seconds slow', () => {
  /** The quick one has few recipes, so its first page reaches the oldest. */
  const slow = () => ({
    'ws://quick.test': { has: every(4) },
    'ws://slow1.test': { has: recipes.filter((_, i) => i % 4 !== 0), delay: 4000 },
    'ws://slow2.test': { has: every(2, 1), delay: 4000 }
  });

  /** Shows recipes as the page does: every 100 ms while the first page comes in. */
  async function visit(pager = new RecipePager(ndk, recipeFilter), onScreen: NDKEvent[] = []) {
    const fetched = [...onScreen];
    const have = new Set(fetched.map((e) => e.id));
    const shown: NDKEvent[][] = [];
    const show = () =>
      shown.push(recipesToShow(fetched, shown.at(-1) ?? onScreen, pager.readyFrom));
    const load = async (limit: number) => {
      const work = pager.next(limit, (e) => !have.has(e.id) && fetched.push(e));
      const flush = setInterval(show, 100);
      const { value } = await timed(work);
      clearInterval(flush);
      show();
      return value;
    };
    let result = await load(100);
    const firstPage = shown.at(-1)!;
    const saved = firstPage.filter((e) => e.created_at! >= pager.readyFrom);
    for (let page = 0; page < 60 && result === 'more'; page++) result = await load(50);
    return { result, shown, firstPage, saved };
  }
  const inOrder = (events: NDKEvent[]) => events.map(dish).sort((a, b) => a - b);
  const timers = () =>
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
    });

  it('keeps every card once it is shown, and skips no recipe', async () => {
    await connect(slow());
    timers();
    const { result, shown, firstPage, saved } = await visit();
    // The case is real: old cards came early, and the first page has gaps.
    expect(shown.some((s) => inOrder(s).join() === every(4).map(dish).join())).toBe(true);
    expect(firstPage.length).toBeGreaterThan(saved.length + 20);
    for (let i = 1; i < shown.length; i++) {
      const now = new Set(shown[i]);
      expect(shown[i - 1].filter((e) => !now.has(e))).toEqual([]);
    }
    expect(result).toBe('end');
    expect(inOrder(shown.at(-1)!)).toEqual(allDishes);
  });

  it('still holds back recipes that others may have newer ones than', () => {
    const [a, b, c] = recipes.map((e) => new NDKEvent(undefined, e));
    expect(recipesToShow([a, b, c], [], b.created_at!)).toEqual([a, b]);
    expect(recipesToShow([a, b, c], [c], a.created_at!)).toEqual([a, c]);
  });

  it('skips none on the next visit, which goes on from what was saved', async () => {
    await connect(slow());
    timers();
    const { saved } = await visit();
    const last = Math.max(...saved.map(dish));
    expect(inOrder(saved)).toEqual(allDishes.slice(0, last + 1));

    const from = Math.min(...saved.map((e) => e.created_at!));
    const second = await visit(new RecipePager(ndk, recipeFilter, from), saved);
    expect(second.result).toBe('end');
    expect(inOrder(second.shown.at(-1)!)).toEqual(allDishes);
  });
});

describe('a remote signer adds the same relays again', () => {
  it('asks each once, and waits for the slow one', async () => {
    const to = {
      'ws://a.test': { has: every(5) },
      'ws://b.test': { has: every(5) },
      'ws://slow.test': { has: recipes, delay: 120 }
    };
    await connect(to);
    // As authManager does: NDK's own addresses, which end in a slash.
    for (const url of [...ndk.pool.relays.keys()]) ndk.addExplicitRelay(url);
    expect(ndk.explicitRelayUrls).toHaveLength(6);

    await new RecipePager(ndk, recipeFilter).next(100, () => {});
    expect(Object.values(relays).map((r) => r.asked!.length)).toEqual([1, 1, 1]);
    const { result, all } = await scroll();
    expect(result).toBe('end');
    expect(all).toEqual(allDishes);
  });
});

it("a relay that connects during a page doesn't move another one's place", async () => {
  await connect({ 'ws://a.test': { has: recipes, delay: 60 } });
  relays['ws://late.test/'] = { has: recipes.slice(-5) };
  const pager = new RecipePager(ndk, recipeFilter);
  const page = pager.next(100, () => {});
  setTimeout(() => ndk.addExplicitRelay('ws://late.test/'), 20);
  await page;
  // NDK did add it to the request that was already waiting.
  expect(relays['ws://late.test/'].asked).toHaveLength(1);
  expect(pager.readyFrom).toBe(recipes[99].created_at);
});

describe('recipes made in the same second', () => {
  it('are all shown when a page ends between them', async () => {
    // 90 to 109 share a second, and the first page is 100.
    const same = recipes.map((e, i) => (i >= 90 && i < 110 ? recipe(i, NEWEST - 90 * 60) : e));
    await connect({ 'ws://a.test': { has: same } });
    const { result, all } = await scroll();
    expect(result).toBe('end');
    expect(all.sort((a, b) => a - b)).toEqual(allDishes);
  });

  it('never make it ask for the same page forever', async () => {
    // More in one second than fit in a page: the rest of that second can't be asked for.
    const same = recipes.map((e, i) => (i >= 100 && i < 200 ? recipe(i, NEWEST - 100 * 60) : e));
    await connect({ 'ws://a.test': { has: same } });
    const { result, all } = await scroll();
    expect(result).toBe('end');
    expect(all.slice(-100)).toEqual(allDishes.slice(200));
  });
});

describe('relays that do not answer', () => {
  it('a silent one costs one wait, not one a page, and the list is not called finished', async () => {
    await connect({
      'ws://a.test': { has: recipes },
      'ws://b.test': { has: every(2), mode: 'silent' }
    });
    fakeTimers();
    const { value, ms } = await timed(scroll());
    expect(value.result).toBe('silent');
    expect(value.all).toEqual(allDishes);
    expect(ms).toBeGreaterThanOrEqual(RECIPE_PAGE_TIMEOUT_MS);
    expect(ms).toBeLessThan(RECIPE_PAGE_TIMEOUT_MS + 1000);
    expect(relays['ws://b.test/'].asked).toHaveLength(1);
  });

  it('is asked again after a rest, and longer after the next one', async () => {
    await connect({ 'ws://a.test': { has: recipes }, 'ws://b.test': { has: [], mode: 'silent' } });
    fakeTimers();
    const pager = new RecipePager(ndk, recipeFilter);
    const next = async () => (await timed(pager.next(10, () => {}))).value;
    const b = relays['ws://b.test/'];
    await next();
    vi.setSystemTime(Date.now() + RELAY_REST_MS - 1000);
    await next();
    expect(b.asked).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1000);
    await next();
    expect(b.asked).toHaveLength(2);
    vi.setSystemTime(Date.now() + RELAY_REST_MS);
    await next();
    expect(b.asked).toHaveLength(2);
  });

  it('shows what a relay has when it comes back', async () => {
    await connect({
      'ws://a.test': { has: every(2) },
      'ws://b.test': { has: every(2, 1), mode: 'silent' }
    });
    fakeTimers();
    const { value: first } = await timed(scroll());
    expect(first.result).toBe('silent');
    expect(first.all).toEqual(every(2).map(dish));

    delete relays['ws://b.test/'].mode;
    // Its newest recipes come first. The older ones already shown must stay.
    const { value: one } = await timed(scroll(first.pager, 1));
    expect(one.result).toBe('more');
    expect(first.pager.readyFrom).toBe(-Infinity);
    const { value: again } = await timed(scroll(first.pager));
    expect(again.result).toBe('end');
    expect([...first.all, ...one.all, ...again.all].sort((a, b) => a - b)).toEqual(allDishes);
  });

  it('a refusal costs no wait, and does not mean it has nothing older', async () => {
    await connect({
      'ws://a.test': { has: recipes },
      'ws://b.test': { has: every(2), mode: 'refuses' }
    });
    fakeTimers();
    const { value, ms } = await timed(scroll());
    expect(value.result).toBe('silent');
    expect(value.all).toEqual(allDishes);
    expect(ms).toBeLessThan(1000);
  });

  it('shows the recipes held back when the others stop answering', async () => {
    await connect({ 'ws://a.test': { has: recipes }, 'ws://b.test': { has: every(3) } });
    fakeTimers();
    const got: NDKEvent[] = [];
    const pager = new RecipePager(ndk, recipeFilter);
    await timed(pager.next(100, (e) => got.push(e)));
    const held = () => got.filter((e) => e.created_at! < pager.readyFrom).length;
    expect(held()).toBeGreaterThan(50);
    for (const relay of Object.values(relays)) relay.mode = 'silent';
    let result: PageResult = 'more';
    while (result === 'more') result = (await timed(pager.next(50, (e) => got.push(e)))).value;
    expect(result).toBe('silent');
    expect(held()).toBe(0);
  });

  it('keeps going, slowly, with a single relay that never says it has finished', async () => {
    await connect({ 'ws://a.test': { has: recipes, mode: 'stalls' } });
    fakeTimers();
    const got: NDKEvent[] = [];
    const pager = new RecipePager(ndk, recipeFilter);
    for (const count of [100, 149, 198]) {
      const { value, ms } = await timed(pager.next(got.length ? 50 : 100, (e) => got.push(e)));
      expect(value).toBe('silent');
      expect(got).toHaveLength(count);
      expect(ms).toBeGreaterThanOrEqual(RECIPE_PAGE_TIMEOUT_MS);
    }
  });
});

it('a relay that ignores where to start counts as finished', async () => {
  await connect({ 'ws://a.test': { has: recipes, mode: 'ignores until' } });
  const { result, shown } = await scroll();
  expect(result).toBe('end');
  expect(shown).toHaveLength(2);
});

it('an old recipe saved in this browser is left out', async () => {
  await connect({ 'ws://a.test': { has: recipes.slice(0, 200) } });
  const { all } = await scroll();
  expect(all).toEqual(allDishes.slice(0, 200));
});

it('stop() ends the wait', async () => {
  await connect({ 'ws://a.test': { has: [], mode: 'silent' } });
  const pager = new RecipePager(ndk, recipeFilter);
  const page = pager.next(100, () => {});
  pager.stop();
  expect(await page).toBe('silent');
});

/** A `.svelte` page can't be loaded in these tests, so check how it uses this. */
describe('/recipes', () => {
  const page = readFileSync('src/routes/recipes/+page.svelte', 'utf8');

  it('asks for every page through the pager', () => {
    expect(page).not.toMatch(/\$ndk\.(subscribe|fetchEvents)/);
    expect(page.match(/new RecipePager\(/g)).toHaveLength(2);
  });

  it('only calls the list finished when the pager does', () => {
    expect(page.match(/exhausted = true/g)).toHaveLength(1);
    expect(page).toMatch(/if \(result === 'end'\) \{\s*exhausted = true;/);
  });

  it('keeps the cards on screen', () => {
    expect(page.match(/events = recipesToShow\(fetched, events, completeFrom\)/g)).toHaveLength(1);
    expect(page).toContain('onScreen: cardsShown');
  });

  it('saves only the part without gaps, so the next visit skips none', () => {
    expect(page).toContain('const complete = completeEvents();');
    expect(page).toContain('setCachedFeed(complete,');
    expect(page).toContain('Math.min(...completeEvents().map(');
  });
});
