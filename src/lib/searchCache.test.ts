// @vitest-environment jsdom

/**
 * The search box and both results pages with the real NDK and its real browser
 * cache. The cache knows nothing of search words: asked for "pasta", it answers
 * with every recipe it has. So a search may show only what the relay sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKFilter } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

vi.hoisted(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  return { page: writable({ url: new URL('https://zap.cooking/'), params: {} }) };
});
vi.mock('$app/navigation', () => ({ afterNavigate: () => {}, goto: async () => {} }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), ndkReady: Promise.resolve(), userPublickey: writable('') };
});
vi.mock('$lib/primalCache', () => ({
  getPrimalCache: () => ({ searchProfiles: async () => [], fetchProfile: async () => null })
}));
vi.mock('$lib/profileStore', async (original: () => Promise<object>) => {
  const { readable } = await import('svelte/store');
  return { ...(await original()), profileFor: () => readable({ status: 'unconfirmed' }) };
});
vi.mock('$lib/feedCache', () => ({ feedCacheService: { getCachedFeed: async () => [] } }));

import { page } from '$app/stores';
import { ndk as siteNdk } from '$lib/nostr';
import { SEARCH_OPTIONS, SEARCH_RELAY } from '$lib/nameSearch';
import { recipeSearchFilters } from '$lib/recipeSearch';
import { openSearch, openTag } from '$lib/searchNav';
import TagsSearchAutocomplete from '../components/TagsSearchAutocomplete.svelte';
import SearchPage from '../routes/search/+page.svelte';
import AdvancedPage from '../routes/search/advanced/+page.svelte';

const ann = generateSecretKey();
const sign = (kind: number, content: string, tags: string[][] = []) =>
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: 1_760_000_000, tags, content }, ann))
  );
type Signed = ReturnType<typeof sign>;
const recipe = (title: string): Signed =>
  sign(30023, '', [
    ['d', title],
    ['title', title],
    ['t', 'zapcooking']
  ]);
const stored: Signed[] = [
  ...['Tomato Orzo Soup', 'Tamales', 'Muffins', 'Pasta bake'].map(recipe),
  sign(1, 'We had muffins for breakfast today'),
  sign(1, 'We had pasta for dinner today')
];
const title = (e: Signed) => e.tags.find((t: string[]) => t[0] === 'title')?.[1] ?? e.content;

/** A relay that does look at the search words. */
class Relay {
  static OPEN = 1;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (m: { data: string }) => void;
  readyState = 0;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(raw: string) {
    const [type, id, ...filters] = JSON.parse(raw) as [string, string, ...NDKFilter[]];
    if (type !== 'REQ') return;
    const found = stored.filter((e) =>
      filters.some((f) => {
        const word = f.search?.split(' ')[0];
        return f.kinds?.includes(e.kind) && (!word || title(e).toLowerCase().includes(word));
      })
    );
    setTimeout(() => {
      for (const e of found) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    }, 20);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

let ndk: NDK | undefined;
let shown: { $destroy(): void }[] = [];
const target = () => document.body.appendChild(document.createElement('div'));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const visit = (path: string) =>
  (page as unknown as Writable<unknown>).set({
    url: new URL(path, 'https://zap.cooking'),
    params: {}
  });
const titlesOnScreen = () =>
  stored.map(title).filter((t) => document.body.textContent!.includes(t));

/** What the shared request gets for these words, with these options. */
async function ask(filters: NDKFilter[], options: object) {
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
  const got = new Set<string>();
  const set = NDKRelaySet.fromRelayUrls([SEARCH_RELAY], ndk!, false);
  const sub = ndk!.subscribe(filters, options, set);
  sub.on('event', (e) => got.add(title(e as unknown as Signed)));
  await pause(150);
  sub.stop();
  return [...got].sort();
}

describe('search, after recipes were loaded elsewhere', () => {
  beforeEach(async () => {
    visit('/');
    if (ndk) return; // one cache for all tests, as on a real visit
    vi.stubGlobal('WebSocket', Relay);
    const { default: RealNDK } = await import('@nostr-dev-kit/ndk');
    const { default: Cache } = await import('@nostr-dev-kit/ndk-cache-dexie');
    ndk = new RealNDK({
      explicitRelayUrls: [SEARCH_RELAY],
      // The cast is the one in nostr.ts: the adapter brings its own copy of NDK's types.
      cacheAdapter: new Cache({ dbName: 'search' }) as never
    });
    await ndk.connect(500);
    (siteNdk as unknown as Writable<NDK>).set(ndk);
    // As /recipes and the feed do.
    await ask([{ kinds: [30023, 1] }], { closeOnEose: true });
  });
  afterEach(() => {
    for (const component of shown) component.$destroy();
    shown = [];
    document.body.innerHTML = '';
  });

  it('needs its options: without them the cache answers too', async () => {
    const filters = recipeSearchFilters('pasta', 20);
    const withCache = { ...SEARCH_OPTIONS, cacheUsage: undefined };
    expect(await ask(filters, withCache)).toEqual([
      'Muffins',
      'Pasta bake',
      'Tamales',
      'Tomato Orzo Soup'
    ]);
    expect(await ask(filters, SEARCH_OPTIONS)).toEqual(['Pasta bake']);
  });

  for (const [word, recipes, posts] of [
    ['pasta', ['Pasta bake'], ['We had pasta for dinner today']],
    ['xqzv', [], []]
  ] as const) {
    it(`suggests only matches for "${word}"`, async () => {
      const props = { placeholderString: 'Search', action: openTag, onSubmitQuery: openSearch };
      shown.push(new TagsSearchAutocomplete({ target: target(), props }));
      const box = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      box.focus();
      box.value = word;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await pause(900);
      expect(document.body.textContent).toContain('See all results');
      expect(titlesOnScreen()).toEqual(recipes);
    });

    it(`finds only matches for "${word}"`, async () => {
      visit(`/search?q=${word}`);
      shown.push(new SearchPage({ target: target() }));
      await pause(700);
      expect(titlesOnScreen()).toEqual(recipes);
      const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent!.trim());
      expect(tabs[0]).toMatch(new RegExp(`Recipes\\s+${recipes.length}$`));
      expect(tabs[2]).toMatch(new RegExp(`Posts\\s+${posts.length}$`));
    });

    // An author's posts are also looked up in the cache without the words.
    for (const author of ['', getPublicKey(ann)]) {
      it(`finds only matches for "${word}" in Advanced search${author && ', by author'}`, async () => {
        visit(`/search/advanced?q=${word}`);
        shown.push(new AdvancedPage({ target: target() }));
        await pause(50);
        const [, from] = document.querySelectorAll<HTMLInputElement>('form input');
        from.value = author;
        from.dispatchEvent(new Event('input', { bubbles: true }));
        document
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await pause(700);
        expect(titlesOnScreen()).toEqual([...recipes, ...posts]);
      });
    }
  }
});
