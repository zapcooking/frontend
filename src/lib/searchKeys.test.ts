// @vitest-environment jsdom

/**
 * The real search boxes and pages, with a made-up network. Everything that would
 * leave the page (Primal, relays, the address bar) is written down in `sent`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';

type Sent = { to: 'primal' | 'relay' | 'address'; what: string };
const net: { sent: Sent[] } = vi.hoisted(() => ({ sent: [] }));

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
    afterNavigate: () => {},
    goto: vi.fn(async (path: string) => {
      net.sent.push({ to: 'address', what: decodeURIComponent(path) });
      const url = new URL(path, 'https://zap.cooking');
      await new Promise((done) => setTimeout(done, 1)); // the real one takes a moment too
      (page as unknown as Writable<unknown>).set({ url, params: {} });
    })
  };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const ask = (filters: unknown) => {
    net.sent.push({ to: 'relay', what: JSON.stringify(filters) });
    // Answers with nothing found; an unanswered search would pause the next ones.
    const on = (what: string, tell: () => void) => what === 'eose' && setTimeout(tell, 1);
    return { on, stop: () => {} };
  };
  return {
    ndk: writable({
      pool: { getRelay: () => ({ connectivity: { status: 1 } }), on: () => {}, relays: new Map() },
      subscribe: ask,
      fetchEvents: async (filters: unknown) => (ask(filters), new Set()),
      fetchEvent: async (filters: unknown) => (ask(filters), null)
    }),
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
      net.sent.push({ to: 'primal', what: query });
      return [];
    },
    fetchProfile: async (pubkey: string) => {
      net.sent.push({ to: 'primal', what: pubkey });
      return null;
    }
  })
}));
vi.mock('$lib/nip29', () => ({ addGroupMember: vi.fn() }));
vi.mock('$lib/feedCache', () => ({ feedCacheService: { getCachedFeed: async () => [] } }));

import { page } from '$app/stores';
import { mobileSearchOpen } from '$lib/stores/mobileSearch';
import { openSearch, openTag } from '$lib/searchNav';
import { searchProfiles } from '$lib/profileSearchService';
import { attachTextareaMentions } from '$lib/sidecar/textareaMentions';
import NewMessageModal from '$lib/components/messages/NewMessageModal.svelte';
import AddMemberModal from '$lib/components/groups/AddMemberModal.svelte';
import TagsSearchAutocomplete from '../components/TagsSearchAutocomplete.svelte';
import MobileSearchOverlay from '../components/MobileSearchOverlay.svelte';
import SearchPage from '../routes/search/+page.svelte';
import AdvancedPage from '../routes/search/advanced/+page.svelte';

// Made-up strings in the right shape, not real keys.
const BODY = 'q9x8gf2tvdw0s3jn54khce6mua7l';
const KEYS = { nsec: `nsec1${BODY}${BODY}qq`, ncryptsec: `ncryptsec1${BODY.repeat(5)}` };
const PASTES = Object.entries(KEYS).flatMap(([name, key]) =>
  Object.entries({
    alone: key,
    'in capitals': key.toUpperCase(),
    'behind nostr:': `nostr:${key}`,
    'behind an at sign': `@${key}`,
    'after other words': `sourdough ${key}`,
    'cut off': key.slice(0, 24)
  }).map(([how, text]) => ({ name: `${name} ${how}`, text }))
);

let shown: { $destroy(): void }[] = [];
const target = () => document.body.appendChild(document.createElement('div'));
const wait = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);
const input = (match: string) => document.querySelector<HTMLInputElement>(match)!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  el.value = text;
  el.selectionStart = el.selectionEnd = text.length;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await wait();
}
async function submit(el: Element) {
  el.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await wait();
}
/** Opens an address the way a link does, without `goto`. */
const visit = (path: string) =>
  (page as unknown as Writable<unknown>).set({
    url: new URL(path, 'https://zap.cooking'),
    params: {}
  });
const to = (where: string) => net.sent.filter((s) => s.to === where).map((s) => s.what);
const words = () => to('primal').concat(to('relay').filter((f) => f.includes('"search"')));

/** Each one puts `text` in a box, or opens it as a link, and presses Enter where it can. */
const PLACES: Record<string, { go: (text: string) => Promise<void>; uses: string[] }> = {
  'New message': {
    uses: ['primal', 'relay'],
    go: async (text) => {
      shown.push(new NewMessageModal({ target: target(), props: { open: true } }));
      await wait();
      await type(input('input[placeholder^="Search by name"]'), text);
    }
  },
  'Add member': {
    uses: ['primal', 'relay'],
    go: async (text) => {
      shown.push(new AddMemberModal({ target: target(), props: { open: true, groupId: 'g' } }));
      await wait();
      await type(input('#member-pubkey'), text);
    }
  },
  'the main search': {
    uses: ['primal', 'relay', 'address'],
    go: async (text) => {
      const props = { placeholderString: 'Search', action: openTag, onSubmitQuery: openSearch };
      shown.push(new TagsSearchAutocomplete({ target: target(), props }));
      await wait();
      await type(input('input'), text);
      await submit(input('input'));
    }
  },
  'the main search on a phone': {
    uses: ['primal', 'relay', 'address'],
    go: async (text) => {
      mobileSearchOpen.set(true);
      shown.push(new MobileSearchOverlay({ target: target() }));
      await wait();
      await type(input('input'), text);
      await submit(input('input'));
    }
  },
  'a tag': {
    uses: ['address'],
    go: async (text) => openTag(text)
  },
  'a direct search link': {
    uses: ['primal', 'relay'],
    go: async (text) => {
      visit(`/search?type=notes&q=${encodeURIComponent(text)}`);
      shown.push(new SearchPage({ target: target() }));
      await wait();
    }
  },
  'a direct Advanced search link': {
    uses: ['relay', 'address'],
    go: async (text) => {
      visit(`/search/advanced?q=${encodeURIComponent(text)}`);
      shown.push(new AdvancedPage({ target: target() }));
      await wait();
      await submit(input('form input'));
    }
  },
  'the words in Advanced search': {
    uses: ['relay', 'address'],
    go: async (text) => {
      visit('/search/advanced');
      shown.push(new AdvancedPage({ target: target() }));
      await wait();
      await type(input('form input'), text);
      await submit(input('form input'));
    }
  },
  'the author in Advanced search': {
    uses: ['primal', 'relay'],
    go: async (text) => {
      visit('/search/advanced');
      shown.push(new AdvancedPage({ target: target() }));
      await wait();
      await type(document.querySelectorAll<HTMLInputElement>('form input')[1], text);
      await submit(input('form input'));
    }
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  visit('/');
  net.sent = [];
});
afterEach(() => {
  for (const component of shown) component.$destroy();
  shown = [];
  mobileSearchOpen.set(false);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

for (const [place, { go, uses }] of Object.entries(PLACES)) {
  describe(place, () => {
    // Shows the box works here, so the silence below means something.
    it('sends an ordinary word', async () => {
      await go('sourdough');
      for (const where of uses) expect(to(where).join(' '), where).toContain('sourdough');
    });

    for (const { name, text } of PASTES) {
      it(`sends nothing for ${name}`, async () => {
        await go(text);
        expect(words()).toEqual([]);
        expect(net.sent.map((s) => s.what).join(' ')).not.toMatch(/sec1/i);
        expect(decodeURIComponent(get(page).url.href)).not.toMatch(/sec1/i);
      });
    }
  });
}

it('takes a key out of the address, and keeps the rest of it', async () => {
  await PLACES['a direct search link'].go(`sourdough ${KEYS.nsec}`);
  expect(to('address')).toEqual(['/search?type=notes']);
  expect(document.body.textContent).not.toMatch(/sec1/i);
});

it('offers no results or Advanced search link for a key', async () => {
  const props = { placeholderString: 'Search', action: openTag, onSubmitQuery: openSearch };
  shown.push(new TagsSearchAutocomplete({ target: target(), props }));
  await type(input('input'), 'sourdough');
  expect(document.body.textContent).toContain('See all results for “sourdough”');
  await type(input('input'), `sourdough ${KEYS.nsec}`);
  input('input').dispatchEvent(new FocusEvent('focus'));
  await wait();
  expect(document.body.textContent).not.toMatch(/See all results|Advanced/);
});

it('runs no Advanced search while another field holds a key', async () => {
  visit('/search/advanced');
  shown.push(new AdvancedPage({ target: target() }));
  await wait();
  const more = [...document.querySelectorAll('button')];
  more.find((b) => b.textContent!.trim() === 'More options')!.click();
  await wait();
  const [words, author, ...rest] = document.querySelectorAll<HTMLInputElement>('form input');
  const exclude = rest.at(-1)!;
  await type(words, 'sourdough');
  for (const field of [author, exclude]) {
    await type(field, KEYS.nsec);
    await submit(field);
    expect(net.sent).toEqual([]);
    await type(field, '');
  }
  await type(exclude, 'rye');
  await submit(exclude);
  expect(to('relay').join(' ')).toContain('sourdough -rye');
});

describe('mention suggestions', () => {
  async function mention(text: string, caret = text.length) {
    const wrap = target();
    const area = wrap.appendChild(document.createElement('textarea'));
    attachTextareaMentions(area, wrap, () => {});
    area.value = text;
    area.selectionStart = area.selectionEnd = caret;
    area.dispatchEvent(new Event('input'));
    await wait();
  }

  it('looks up a name', async () => {
    await mention('Bread by @seth');
    expect(to('primal')).toEqual(['seth']);
  });

  for (const [name, key] of Object.entries(KEYS)) {
    it(`sends nothing for ${name}, whole, cut off, or with the caret inside it`, async () => {
      await mention(`Bread by @${key}`);
      await mention(`Bread by @${key.slice(0, 24)}`);
      await mention(`Bread by @${key}`, 'Bread by @'.length + 20);
      expect(net.sent).toEqual([]);
    });
  }
});

describe('people search', () => {
  const pubkey = '85df822a86599ffbe8143db1e1e1bf2d162fa60fc685c65515963e67cfd7499f';

  it('still finds a person by public key', async () => {
    const npub = nip19.npubEncode(pubkey);
    const nprofile = nip19.nprofileEncode({ pubkey, relays: ['wss://nos.lol'] });
    for (const text of [pubkey, npub, `nostr:${npub}`, `@${npub}`, nprofile]) {
      expect(await searchProfiles(text), text).toEqual([{ pubkey, npub }]);
    }
  });

  it('still looks up names and NIP-05 addresses', async () => {
    for (const text of ['Seth', 'seth@zap.cooking']) {
      const search = searchProfiles(text);
      await wait(5000);
      await search;
      expect(to('primal')).toContain(text);
      expect(to('relay').join(' ')).toContain(text);
    }
  });
});
