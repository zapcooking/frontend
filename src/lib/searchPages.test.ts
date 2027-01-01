// @vitest-environment jsdom

/**
 * The real search box and results page with a made-up network: what is shown
 * first, what happens when a search finds nothing or fails, and that nothing
 * moves once it is on screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';

type Posted = {
  id: string;
  kind: number;
  pubkey: string;
  tags: string[][];
  content: string;
  created_at: number;
};
type Filter = { kinds: number[]; search?: string; limit?: number };
interface Net {
  asked: Filter[];
  people: string[];
  paths: string[];
  afterNavigate: ((nav: { type: string }) => void)[];
  recipes: Posted[];
  posts: Posted[];
  profiles: object[];
  relayFinishes: boolean;
  relayDelay: number;
  primalWorks: boolean;
  primalDelay: number;
  names: Record<string, string>;
}
// Filled in before each test.
const net: Net = vi.hoisted(() => ({}) as never);

// The wallet code reads it soon after it loads.
vi.hoisted(() =>
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  return { page: writable({ url: new URL('https://zap.cooking/'), params: {} }) };
});
vi.mock('$app/navigation', async () => {
  const { page } = await import('$app/stores');
  return {
    afterNavigate: (run: (nav: { type: string }) => void) => net.afterNavigate.push(run),
    goto: vi.fn(async (path: string) => {
      net.paths.push(path);
      await new Promise((done) => setTimeout(done, 1));
      const url = new URL(path, 'https://zap.cooking');
      (page as unknown as Writable<unknown>).set({ url, params: {} });
      for (const run of net.afterNavigate) run({ type: 'goto' });
    })
  };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const subscribe = (filters: Filter | Filter[]) => {
    // Only searches: the box also loads recent recipes ahead of time.
    const list = [filters].flat().filter((f) => f.search);
    net.asked.push(...list);
    const answers = list.some((f) => f.kinds.includes(30023))
      ? net.recipes
      : list.some((f) => f.kinds.includes(1))
        ? net.posts
        : [];
    const finishes = net.relayFinishes;
    // People come from Primal; the relay's own people search is never the slow part.
    const delay = list.some((f) => f.kinds.includes(0)) ? 1 : net.relayDelay;
    return {
      on: (what: string, tell: (event?: unknown) => void) => {
        if (what === 'event') setTimeout(() => answers.forEach((e) => tell(e)), delay);
        if (what === 'eose' && finishes) setTimeout(() => tell(), delay + 1);
      },
      stop: () => {}
    };
  };
  return {
    ndk: writable({
      pool: { getRelay: () => ({ connectivity: { status: 1 } }), on: () => {}, relays: new Map() },
      subscribe,
      fetchEvents: async () => new Set(),
      fetchEvent: async () => null
    }),
    ndkReady: Promise.resolve(),
    userPublickey: writable('')
  };
});
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => ({
  ...(await original()),
  NDKRelaySet: { fromRelayUrls: () => ({}) }
}));
vi.mock('$lib/primalCache', () => ({
  getPrimalCache: () => ({
    searchProfiles: async (query: string) => {
      net.people.push(query);
      await new Promise((done) => setTimeout(done, net.primalDelay));
      if (!net.primalWorks) throw new Error('down');
      return net.profiles;
    },
    fetchProfile: async () => null
  })
}));
vi.mock('$lib/profileStore', async (original: () => Promise<object>) => {
  const { readable } = await import('svelte/store');
  return {
    ...(await original()),
    profileFor: (pubkey: string) =>
      readable(
        net.names[pubkey]
          ? { status: 'found', profile: { pubkey, name: net.names[pubkey] } }
          : { status: 'unconfirmed' }
      )
  };
});
vi.mock('$lib/muteListStore', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return { ...(await original()), mutedPubkeys: writable(new Set()) };
});
vi.mock('$lib/feedCache', () => ({ feedCacheService: { getCachedFeed: async () => [] } }));

import { page } from '$app/stores';
import { mutedPubkeys as muted } from '$lib/muteListStore';
import { setHiddenList } from '$lib/blockedAccounts';
import { hashOf } from '$lib/hiddenList';
import { openSearch, openTag } from '$lib/searchNav';
import TagsSearchAutocomplete from '../components/TagsSearchAutocomplete.svelte';
import SearchPage from '../routes/search/+page.svelte';

const mute = (keys: string[]) => (muted as unknown as Writable<Set<string>>).set(new Set(keys));
const key = (n: number) => n.toString(16).padStart(64, '0');
const COOK = key(1);
const recipe = (n: number, title = `Pasta ${n}`, pubkey = COOK): Posted => ({
  id: key(1000 + n),
  kind: 30023,
  pubkey,
  created_at: 1,
  content: '',
  tags: [
    ['d', `r${n}`],
    ['title', title],
    ['t', 'zapcooking']
  ]
});
const post = (n: number): Posted => ({
  id: key(5000 + n),
  kind: 1,
  pubkey: key(77),
  created_at: n,
  content: `I made some lovely pasta today, number ${n}`,
  tags: []
});
const person = (n: number, name?: string, more: object = {}) => ({
  pubkey: key(200 + n),
  name,
  ...more
});

let shown: { $destroy(): void }[] = [];
const target = () => document.body.appendChild(document.createElement('div'));
const wait = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);
const text = (el: Element | null = document.body) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const visit = (path: string) =>
  (page as unknown as Writable<unknown>).set({
    url: new URL(path, 'https://zap.cooking'),
    params: {}
  });
/** Each row holds its text, and there are no other rows. */
function expectRows(rows: string[], parts: string[]) {
  expect(rows).toHaveLength(parts.length);
  parts.forEach((part, i) => expect(rows[i]).toContain(part));
}
const button = (label: string) => all('button').find((b) => text(b) === label)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  visit('/');
  Object.assign(net, {
    asked: [],
    people: [],
    paths: [],
    afterNavigate: [],
    recipes: [],
    posts: [],
    profiles: [],
    relayFinishes: true,
    relayDelay: 1,
    primalWorks: true,
    primalDelay: 1,
    names: { [COOK]: 'Ann' }
  });
});
afterEach(() => {
  for (const component of shown) component.$destroy();
  shown = [];
  mute([]);
  setHiddenList({ accounts: [], posts: [], addresses: [] });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('suggestions', () => {
  const box = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const rows = () => all('[role="option"]').filter((el) => !el.closest('.waiting'));
  const press = (k: string, el: Element = box()) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    return wait(1);
  };
  async function type(words: string, ms = 3000) {
    box().value = words;
    box().dispatchEvent(new Event('input', { bubbles: true }));
    await wait(ms);
  }
  beforeEach(async () => {
    const props = {
      placeholderString: 'Search recipes',
      action: openTag,
      onSubmitQuery: openSearch
    };
    shown.push(new TagsSearchAutocomplete({ target: target(), props }));
    await wait(1);
    box().focus();
  });

  it('shows recipes, then tags, then people, then all results', async () => {
    net.recipes = [1, 2, 3, 4].map((n) => recipe(n));
    net.profiles = [
      person(1, 'PastaGringo', { nip05: 'p@example.com' }),
      person(2, 'B'),
      person(3, 'C')
    ];
    await type('pasta');
    expect(all('.heading').map(text)).toEqual(['Recipes', 'Tags', 'People']);
    expectRows(rows().map(text), [
      'Pasta 1 By Ann',
      'Pasta 2',
      'Pasta 3',
      'Pasta',
      'PastaGringo p@example.com',
      'B',
      'See all results for “pasta” →',
      'Advanced'
    ]);
    // Posts have their own tab on the results page.
    expect(net.asked.flatMap((f) => f.kinds).filter((k) => k === 1 || k === 1111)).toEqual([]);
  });

  it('shows only the links to more when nothing matches', async () => {
    await type('zzzz');
    expect(rows().map(text)).toEqual(['See all results for “zzzz” →', 'Advanced']);
    expect(text()).not.toMatch(/no results|searching/i);
  });

  it('says there are no suggestions, but only once every group is done', async () => {
    const said = () => [text(document.querySelector('.nothing')), text(all('[role="status"]')[0])];
    const line = 'No suggestions for “zzzz”';
    net.relayDelay = 300;
    net.primalDelay = 1200;
    const status = all('[role="status"]')[0];
    await type('zzzz', 1400);
    expect(said()).toEqual(['', '']); // people are still coming
    await wait(6000);
    expect(said()).toEqual([line, line]);
    expect(all('[role="status"]')[0]).toBe(status);

    net.relayDelay = 1400;
    net.primalDelay = 1;
    await type('zzz', 1000);
    expect(said()).toEqual(['', '']); // recipes are
    await wait(6000);
    expect(said()[0]).toBe('No suggestions for “zzz”');
    await press('Escape');
    expect(said()).toEqual(['', '']);
  });

  it('does not say so when something matches', async () => {
    const nothing = () => document.querySelector('.nothing');
    await type('mexi'); // only a tag
    expect(text()).toContain('Mexican');
    expect(nothing()).toBeNull();
    net.recipes = [recipe(1, 'Zzq')];
    await type('zzq');
    expect(nothing()).toBeNull();
    net.recipes = [];
    net.profiles = [person(1, 'Xqz')];
    await type('xqz');
    expect(nothing()).toBeNull();
    await type(nip19.noteEncode(key(8)));
    expect(text()).toContain('View note');
    expect(text()).not.toContain('No suggestions');
  });

  it('never moves a row that is on screen', async () => {
    net.recipes = [recipe(1)];
    net.relayDelay = 900;
    net.profiles = [person(1, 'First'), person(2, 'Second')];
    await type('pasta', 800);
    // People answered, but the recipes above them haven't.
    expect(rows().map(text)).toEqual(['See all results for “pasta” →', 'Advanced']);
    await wait(1000);
    expectRows(rows().map(text).slice(0, 4), ['Pasta 1', 'Pasta', 'First', 'Second']);
  });

  // The links below the list stay where they are while placeholders go away.
  for (const [recipes, people] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [3, 2]
  ]) {
    it(`keeps its height with ${recipes} recipes and ${people} people`, async () => {
      net.recipes = [1, 2, 3].slice(0, recipes).map((n) => recipe(n, `Zzq ${n}`));
      net.profiles = [1, 2].slice(0, people).map((n) => person(n, `Cook ${n}`));
      net.relayDelay = 300;
      net.primalDelay = 900;
      const height = () => {
        const spare = document.querySelector<HTMLElement>('.spare')!.style;
        return {
          rows: all('.row').length + Number(spare.getPropertyValue('--rows')),
          headings: all('.heading').length + Number(spare.getPropertyValue('--headings'))
        };
      };
      await type('zzq', 1);
      for (let ms = 0; ms < 8000; ms += 100) {
        expect(height(), `after ${ms} ms`).toEqual({ rows: 5, headings: 2 });
        await wait(100);
      }
      expect(all('.row')).toHaveLength(recipes + people);
    });
  }

  it('fills up with looser matches it already has, after the better ones', async () => {
    const loose = recipe(1, 'Orzo soup');
    loose.tags.push(['summary', 'With tiny pasta']);
    net.recipes = [loose];
    await type('soup');
    net.recipes = [recipe(2, 'Pasta bake')];
    await type('pasta');
    expect(rows().map(text)[0]).toContain('Pasta bake');
    expect(rows().map(text)[1]).toContain('Orzo soup');
  });

  it('leaves out recipes that come too late', async () => {
    net.recipes = [recipe(1)];
    net.relayDelay = 2500;
    await type('pasta', 2000);
    const before = rows().map(text);
    await wait(3000);
    expect(rows().map(text)).toEqual(before);
    expect(text()).not.toContain('Pasta 1');
  });

  it('opens a row with the arrow keys and Enter, and closes with Escape', async () => {
    net.recipes = [recipe(1)];
    await type('pasta');
    await press('ArrowDown');
    expect(box().getAttribute('aria-activedescendant')).toBe(rows()[0].id);
    await press('Escape');
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(box());
    await press('ArrowDown');
    await press('ArrowDown');
    await press('Enter');
    expectRows(net.paths, ['/recipe/naddr1']);
  });

  it('makes every row reachable with Tab', async () => {
    net.recipes = [recipe(1)];
    net.profiles = [person(1, 'First')];
    await type('pasta');
    for (const row of rows()) {
      row.focus();
      expect(document.activeElement).toBe(row);
    }
  });

  it('keeps the words on the results page, and clears them elsewhere', async () => {
    await type('pasta');
    box()
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await wait();
    expect(net.paths).toEqual(['/search?q=pasta']);
    expect(box().value).toBe('pasta');
    visit('/search?q=soup');
    await wait(1);
    expect(box().value).toBe('soup');
    visit('/recent');
    await wait(1);
    expect(box().value).toBe('');
  });

  it('never shows a key from a link', async () => {
    visit('/search?q=soup');
    await wait(1);
    visit(`/search?q=nsec1${'q9x8gf2t'.repeat(7)}`); // made up
    await wait(1);
    expect(box().value).toBe('');
  });

  it('clears with its button and stays in the box', async () => {
    await type('pasta');
    document.querySelector<HTMLElement>('[aria-label="Clear search"]')!.click();
    await wait(1);
    expect(box().value).toBe('');
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(box());
  });

  it('leaves out muted and hidden accounts', async () => {
    mute([COOK, key(201)]);
    setHiddenList({ accounts: [hashOf(key(202))], posts: [], addresses: [] });
    net.recipes = [recipe(1), recipe(2, 'Pasta from Bob', key(2))];
    net.profiles = [person(1, 'Muted'), person(2, 'Hidden'), person(3, 'Fine')];
    await type('pasta');
    expect(text()).not.toMatch(/Pasta 1|Muted|Hidden/);
    expect(text()).toContain('Pasta from Bob');
    expect(text()).toContain('Fine');
  });

  const pubkey = key(9);
  const naddr = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'x' });
  const PASTED: Record<string, string> = {
    [nip19.npubEncode(pubkey)]: '/user/',
    [nip19.nprofileEncode({ pubkey, relays: [] })]: '/user/',
    [nip19.noteEncode(key(8))]: '/note1',
    [nip19.neventEncode({ id: key(8) })]: '/nevent1',
    [naddr]: `/recipe/${naddr}`
  };
  for (const [id, path] of Object.entries(PASTED)) {
    for (const pasted of [id, `nostr:${id}`]) {
      it(`opens ${pasted.slice(0, 14)}`, async () => {
        await type(pasted);
        box()
          .closest('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait();
        expectRows(net.paths, [path]);
        expect(net.asked.concat(net.people as never)).toEqual([]);
      });
    }
  }
});

describe('the tag picker in the recipe editor', () => {
  it('still completes tags, and asks nobody', async () => {
    const picked: string[] = [];
    const props = { placeholderString: 'Add a tag', action: (t: string) => picked.push(t) };
    shown.push(new TagsSearchAutocomplete({ target: target(), props }));
    await wait();
    const input = document.querySelector<HTMLInputElement>('input')!;
    const submit = async (words: string) => {
      input.value = words;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait();
      const seen = text();
      input
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await wait(1);
      return seen;
    };
    expect(await submit('mexi')).toContain('Mexican');
    expect(await submit('zzzz')).toContain('Press Enter to add "zzzz" as a tag');
    expect(picked).toEqual(['Mexican', 'zzzz']);
    expect([net.asked, net.people, net.paths]).toEqual([[], [], []]);
  });
});

describe('the results page', () => {
  const open = async (path: string, ms = 2000) => {
    visit(path);
    shown.push(new SearchPage({ target: target() }));
    await wait(ms);
  };
  const tabs = () => all('[role="tab"]').map(text);
  const tab = (name: string) => all('[role="tab"]').find((t) => text(t).startsWith(name))!;
  const status = () => text(document.querySelector('.status'));
  const cards = () => all('a.card').map(text);

  it('opens on recipes: twelve, then more', async () => {
    net.recipes = Array.from({ length: 30 }, (_, n) => recipe(n));
    net.posts = [post(1)];
    await open('/search?q=pasta');
    expect(tabs()).toEqual(['Recipes 30', 'People 0', 'Posts 1']);
    expect(tab('Recipes').getAttribute('aria-selected')).toBe('true');
    expect(cards()).toHaveLength(12);
    expect(cards()[0]).toBe('🍳 Pasta 0 By Ann');
    expect(net.asked.find((f) => f.kinds.includes(30023))!.limit).toBe(100);

    button('Show more recipes').click();
    await wait(1);
    expect(cards()).toHaveLength(24);
    expect(document.activeElement).toBe(all('a.card')[12]);
    button('Show more recipes').click();
    await wait(1);
    expect(cards()).toHaveLength(30);
    expect(button('Show more recipes')).toBeUndefined();
  });

  it('marks a count that reached the limit', async () => {
    net.recipes = Array.from({ length: 130 }, (_, n) => recipe(n));
    await open('/search?q=pasta');
    expect(tabs()[0]).toBe('Recipes 100+');
  });

  it('switches groups without searching again', async () => {
    net.recipes = [recipe(1)];
    net.profiles = [person(1, 'Gringo')];
    await open('/search?q=pasta');
    const before = [net.asked.length, net.people.length];
    tab('People').click();
    await wait();
    expect(net.paths).toEqual(['/search?q=pasta&type=people']);
    expectRows(all('a.person').map(text), ['Gringo']);
    expect(document.activeElement).toBe(tab('People'));
    tab('People').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await wait();
    expect(net.paths.at(-1)).toBe('/search?q=pasta');
    expect(cards()).toHaveLength(1);
    expect([net.asked.length, net.people.length]).toEqual(before);
  });

  it('still opens older links to notes', async () => {
    net.posts = [post(1)];
    await open('/search?type=notes&q=pasta');
    expect(tab('Posts').getAttribute('aria-selected')).toBe('true');
    expect(all('article')).toHaveLength(1);
  });

  it('searches again when the address changes, as Back does', async () => {
    net.recipes = [recipe(1)];
    await open('/search?q=pasta');
    net.recipes = [recipe(2, 'Soup')];
    visit('/search?q=soup');
    await wait(2000);
    expect(cards()).toEqual(['🍳 Soup By Ann']);
    expect(net.people).toEqual(['pasta', 'soup']);
  });

  it('puts a new search at its title', async () => {
    await open('/search?q=pasta');
    expect(document.activeElement).toBe(document.body);
    openSearch('soup');
    await wait();
    expect(document.activeElement).toBe(document.querySelector('h1'));
  });

  it('stays on recipes when only others match, and links to them', async () => {
    net.posts = [post(1), post(2)];
    net.profiles = [person(1, 'Gringo')];
    await open('/search?q=pasat');
    expect(status()).toBe(
      'No recipes found for “pasat”. Check the spelling or try one ingredient.'
    );
    expect(tab('Recipes').getAttribute('aria-selected')).toBe('true');
    expect(net.paths).toEqual([]);
    expect(button('See people (1)')).toBeTruthy();
    button('See posts (2)').click();
    await wait();
    expect(document.activeElement).toBe(tab('Posts'));
    expect(all('article')).toHaveLength(2);
  });

  it('says so while it is looking', async () => {
    net.relayDelay = 3000;
    await open('/search?q=pasta', 500);
    expect(status()).toBe('Looking for recipes…');
    expect(tabs()[0]).toBe('Recipes …');
  });

  it('tells a failed search from an empty one, for each group', async () => {
    net.relayFinishes = false;
    net.profiles = [person(1, 'Gringo')];
    await open('/search?q=pasta', 10_000);
    expect(status()).toBe("We couldn't load recipes. Check your connection and try again.");
    expect(tabs()).toEqual(['Recipes', 'People 1', 'Posts']);

    net.relayFinishes = true;
    net.recipes = [recipe(1)];
    button('Try again').click();
    await wait(2000);
    expect(cards()).toHaveLength(1);
    expect(status()).toBe('');
    expect(document.activeElement).toBe(document.querySelector('.status'));

    tab('Posts').click();
    await wait();
    expect(status()).toBe("We couldn't load posts. Check your connection and try again.");
  });

  it('keeps what arrived before a failure', async () => {
    net.relayFinishes = false;
    net.recipes = [recipe(1)];
    await open('/search?q=pasta', 10_000);
    expect(cards()).toHaveLength(1);
    expect(tabs()[0]).toBe('Recipes 1');
    expect(status()).toContain("couldn't load recipes");
  });

  it('can ask for people again right after a failure', async () => {
    net.primalWorks = false;
    await open('/search?q=pasta&type=people', 10_000);
    expect(status()).toBe("We couldn't load people. Check your connection and try again.");
    net.primalWorks = true;
    net.profiles = [person(1, 'Gringo')];
    button('Try again').click();
    await wait(2000);
    expect(all('a.person')).toHaveLength(1);
  });

  it('asks the search relay again too, though it pauses after a failure', async () => {
    net.primalWorks = false;
    net.relayFinishes = false;
    await open('/search?q=pasta&type=people', 10_000);
    expect(status()).toContain("couldn't load people");
    const asked = () => net.asked.filter((f) => f.kinds.includes(0)).length;
    const before = asked();
    visit('/search?q=soup&type=people');
    await wait(10_000);
    expect(asked()).toBe(before);
    expect(status()).toContain("couldn't load people");
    button('Try again').click();
    await wait(10_000);
    expect(asked()).toBe(before + 1);
  });

  it('never shows a key for a person', async () => {
    const npub = nip19.npubEncode(key(204));
    net.profiles = [
      person(1),
      person(2, '', { nip05: `${nip19.npubEncode(key(202))}@npub.cash` }),
      person(3, `${nip19.npubEncode(key(203)).slice(0, 10)}…`, { nip05: '_@example.com' }),
      person(4, npub)
    ];
    await open('/search?q=pasta&type=people');
    expect(all('a.person')).toHaveLength(4);
    expect(text()).not.toMatch(/npub1/);
    expect(text(all('a.person')[2])).toMatch(/example\.com$/);
    expect(text()).not.toContain('_@');
  });

  it('leaves out muted and hidden accounts, also when they change', async () => {
    net.recipes = [recipe(1), recipe(2, 'Bob’s', key(2)), recipe(3, 'Cat’s', key(3))];
    net.profiles = [person(1, 'Dan'), person(2, 'Eve')];
    mute([COOK]);
    await open('/search?q=pasta');
    expect(tabs().slice(0, 2)).toEqual(['Recipes 2', 'People 2']);
    mute([COOK, key(2), key(201)]);
    await wait(1);
    expect(tabs().slice(0, 2)).toEqual(['Recipes 1', 'People 1']);
    setHiddenList({ accounts: [hashOf(key(3)), hashOf(key(202))], posts: [], addresses: [] });
    await wait(1);
    expect(tabs().slice(0, 2)).toEqual(['Recipes 0', 'People 0']);
  });

  it('asks nothing without words', async () => {
    await open('/search');
    expect(text(document.querySelector('h1'))).toBe('Search');
    expect(tabs()).toEqual([]);
    expect([net.asked.length, net.people.length]).toEqual([0, 0]);
  });
});
