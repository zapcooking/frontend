// @vitest-environment jsdom
/**
 * The real /recipes and tag pages when most of the newest recipes are by an account held out
 * of discovery ($lib/discovery/config): real NDK, against a small relay in memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';

const m = vi.hoisted(() => ({
  entries: [] as { pubkey: string; reason: string; since: string }[],
  ndk: null as unknown,
  saved: null as unknown[] | null
}));

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$lib/discovery/exclusion', async (importOriginal: () => Promise<unknown>) => {
  const real = (await importOriginal()) as typeof import('$lib/discovery/exclusion');
  return {
    ...real,
    isDiscoveryExcluded: (pubkey: string) =>
      real.isDiscoveryExcluded(pubkey, real.exclusionSet(m.entries))
  };
});
vi.mock('$app/stores', async () => ({
  page: (await import('svelte/store')).readable({
    url: new URL('https://zap.cooking/tag/Dessert'),
    params: { slug: 'Dessert' }
  })
}));
vi.mock('$lib/nostr', async () => {
  const { readable, writable } = await import('svelte/store');
  return {
    ndk: readable(null, (set) => set(m.ndk as null)),
    userPublickey: writable(''),
    ndkConnected: writable(true),
    ensureNdkConnected: async () => {},
    getCurrentRelayGeneration: () => 1
  };
});
vi.mock('$lib/feedCache', () => ({
  feedCacheService: { getCachedFeed: async () => m.saved, setCachedFeed: async () => {} }
}));
vi.mock('$lib/reads/moderationClient', () => ({ isBlockedFromReads: () => false }));
vi.mock('$lib/muteListStore', async () => ({
  muteListStore: (await import('svelte/store')).writable({ muteList: null })
}));

import RecipesPage from './recipes/+page.svelte';
import TagPage from './tag/[slug]/+page.svelte';

const heldOutKey = generateSecretKey();
const heldOut = getPublicKey(heldOutKey);
const cookKeys = Array.from({ length: 5 }, () => generateSecretKey());
const CONTENT =
  '## Details\n\n- ⏲️ Prep time: 10 min\n- 🍳 Cook time: 15 min\n- 🍽️ Servings: 2\n\n' +
  '## Ingredients\n\n- 1 cup rice\n\n## Directions\n\n1. Cook the rice.\n';
const TOTAL = 400;
/** Newest first. Nine of every ten are by the held-out account, the tenth by one of five cooks. */
const recipes: Event[] = Array.from({ length: TOTAL }, (_, i) => {
  const cook = i % 10 === 9 ? cookKeys[((i - 9) / 10) % 5] : null;
  return finalizeEvent(
    {
      kind: 30023,
      created_at: 1_760_000_000 - i * 60,
      tags: [
        ['d', `dish-${i}`],
        ['title', cook ? `Home dish ${i}` : `Archived dish ${i}`],
        ['image', `https://image.nostr.build/${i}.jpg`],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-dessert']
      ],
      content: CONTENT
    },
    cook ?? heldOutKey
  );
});

class RelaySocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: () => void;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text: string) {
    const [type, id, filter] = JSON.parse(text);
    if (type !== 'REQ') return;
    setTimeout(() => {
      if (filter.kinds?.includes(30023)) {
        recipes
          .filter((e) => e.created_at <= (filter.until ?? Infinity))
          .slice(0, filter.limit)
          .forEach((e) => this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) }));
      }
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.());
  }
}

/** The end of the list is on screen while there are fewer than `room` cards above it. */
let room = 20;
const watching = new Set<(entries: { isIntersecting: boolean }[]) => void>();
class EndOfList {
  constructor(private tell: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() {
    watching.add(this.tell);
    // As in a browser: the first answer comes on its own, right after.
    setTimeout(() => {
      if (watching.has(this.tell)) this.tell([{ isIntersecting: endInView() }]);
    });
  }
  disconnect() {
    watching.delete(this.tell);
  }
  unobserve() {}
}
const titles = () =>
  [...(document.body.textContent ?? '').matchAll(/(Home|Archived) dish \d+/g)].map((t) => t[0]);
const home = () => new Set(titles().filter((t) => t.startsWith('Home')));
const archived = () => titles().filter((t) => t.startsWith('Archived'));
const endInView = () => home().size + archived().length < room;
let inView = true;
function look() {
  const now = endInView();
  if (now === inView) return;
  inView = now;
  watching.forEach((tell) => tell([{ isIntersecting: now }]));
}

let open: SvelteComponent | null = null;
let looking: ReturnType<typeof setInterval>;
function show(which: 'recipes' | 'tag', holdOut = true) {
  m.entries = holdOut ? [{ pubkey: heldOut, reason: 'test entry', since: '2026-12-28' }] : [];
  open = new (which === 'recipes' ? RecipesPage : TagPage)({ target: document.body });
}

beforeEach(async () => {
  vi.stubGlobal('WebSocket', RelaySocket);
  vi.stubGlobal('IntersectionObserver', EndOfList);
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));
  for (const level of ['log', 'warn'] as const) vi.spyOn(console, level).mockReturnValue();
  room = 20;
  inView = true;
  m.saved = null;
  const ndk = new NDK({ explicitRelayUrls: ['ws://relay.test'] });
  m.ndk = ndk;
  void ndk.connect();
  await vi.waitFor(() => expect(ndk.pool.connectedRelays()).toHaveLength(1));
  looking = setInterval(look, 5);
});
afterEach(() => {
  clearInterval(looking);
  open?.$destroy();
  open = null;
  watching.clear();
  document.body.innerHTML = '';
  for (const relay of (m.ndk as NDK).pool.relays.values()) relay.disconnect();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const within = { timeout: 8000, interval: 20 };

describe('/recipes when nine of ten new recipes are by a held-out account', () => {
  it('fills the first screen with other cooks, then keeps loading to the end', async () => {
    show('recipes');
    await vi.waitFor(() => expect(home().size).toBeGreaterThanOrEqual(20), within);
    expect(archived()).toEqual([]);
    expect(home().size).toBeLessThan(TOTAL / 10);

    room = Infinity;
    await vi.waitFor(() => expect(home().size).toBe(TOTAL / 10), within);
    expect(archived()).toEqual([]);
    await vi.waitFor(
      () => expect(document.body.textContent).toContain("That's every recipe we know about"),
      within
    );
  }, 20_000);

  it('goes on from a page saved on this device before the account was held out', async () => {
    // Only the account's recipes: nothing saved is left to show.
    m.saved = recipes.slice(0, 9).map((e) => new NDKEvent(m.ndk as NDK, e));
    show('recipes');
    await vi.waitFor(() => expect(home().size).toBeGreaterThanOrEqual(20), within);
    expect(archived()).toEqual([]);
  }, 20_000);

  it('shows the account again once the entry is removed (the control)', async () => {
    show('recipes', false);
    await vi.waitFor(() => expect(archived().length).toBeGreaterThan(0), within);
  }, 20_000);
});

describe('a tag page', () => {
  it('shows the other cooks and not the held-out account', async () => {
    show('tag');
    // The page asks for 256 recipes: 25 of them are by the cooks.
    await vi.waitFor(() => expect(home().size).toBe(25), within);
    expect(archived()).toEqual([]);
  }, 20_000);

  it('shows the account again once the entry is removed (the control)', async () => {
    show('tag', false);
    await vi.waitFor(() => expect(archived().length).toBeGreaterThan(0), within);
  }, 20_000);
});
