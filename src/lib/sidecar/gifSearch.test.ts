// @vitest-environment jsdom

/** The composer's real GIF picker and the app's GIF route, with a made-up network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable(''), getCurrentRelays: () => [] };
});

import { routeGifSearchThroughApp } from './host';
import '$lib/vendor/sidecar/composer-core.js';

// Made-up strings in the right shape, not real keys.
const body = 'q9x8gf2tvdw0s3jn54khce6mua7l';
const KEYS = {
  'an nsec': `nsec1${body}${body}qq`,
  'an ncryptsec': `ncryptsec1${body.repeat(5)}`,
  'an nsec in capitals': `NSEC1${body.toUpperCase()}`,
  'an nsec after other words': `pie nostr:nsec1${body}`,
  'an nsec without its first letter': `sec1${body}${body}qq`
};
const API = 'https://gifs.nostr.build/api/v1';

const network = vi.fn();
let release: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  network.mockReset();
  network.mockImplementation(async () => new Response('{"items":[],"terms":[],"count":0}'));
  vi.stubGlobal('fetch', network);
  release = routeGifSearchThroughApp();
});
afterEach(() => {
  release();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const requested = () => network.mock.calls.map(([url]: unknown[]) => decodeURIComponent(String(url)));

function openPicker() {
  const core = (window as any).SidecarCore;
  const picker = core.buildGifPicker({ onPick: () => {} });
  document.body.append(picker.addBtn, picker.wrap);
  picker.open();
  const input = picker.wrap.querySelector('input.gif-search') as HTMLInputElement;
  return {
    status: () => picker.wrap.querySelector('.gif-status') as HTMLElement,
    async type(text: string) {
      input.value = text;
      input.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(1000);
    },
    async pressEnter(text: string) {
      input.value = text;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await vi.advanceTimersByTimeAsync(1000);
    }
  };
}

describe('GIF picker', () => {
  it('searches and suggests through the app for ordinary words', async () => {
    await openPicker().type('sourdough');
    expect(requested()).toEqual([
      '/api/gif-search?q=sourdough&limit=24&offset=0&safe=1',
      '/api/gif-suggest?q=sourdough&limit=6&safe=1'
    ]);
  });

  for (const [name, key] of Object.entries(KEYS)) {
    it(`asks for nothing when the text holds ${name}`, async () => {
      const picker = openPicker();
      await picker.type(key);
      await picker.pressEnter(key);
      expect(requested()).toEqual([]);
      // An empty result, not a connection problem.
      expect(picker.status().classList.contains('error')).toBe(false);
      expect(picker.status().textContent).toContain('No GIFs found');

      await picker.type('pie');
      expect(requested()).toHaveLength(2);
    });
  }

  it('still searches for a public key and for words with sec1 in them', async () => {
    const npub = nip19.npubEncode('85df822a86599ffbe8143db1e1e1bf2d162fa60fc685c65515963e67cfd7499f');
    const picker = openPicker();
    for (const text of [npub, 'parsec1', 'infosec1 meetup']) {
      network.mockClear();
      await picker.pressEnter(text);
      expect(requested()).toHaveLength(1);
    }
  });
});

describe('routeGifSearchThroughApp', () => {
  it('answers a key itself on both GIF routes and leaves other requests alone', async () => {
    const q = encodeURIComponent(KEYS['an nsec']);
    for (const path of ['search', 'suggest']) {
      const res = await window.fetch(`${API}/${path}?limit=6&q=${q}`);
      expect(await res.json()).toEqual({ items: [], terms: [], count: 0, offset: 0 });
    }
    expect(network).not.toHaveBeenCalled();
    await window.fetch('https://example.com/x');
    await window.fetch(`${API}/search`);
    expect(requested()).toEqual(['https://example.com/x', '/api/gif-search']);
  });
});
