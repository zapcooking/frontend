// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const YOU = 'b'.repeat(64);
const h = vi.hoisted(() => ({ answer: (() => null) as (f: any) => any[] | null, asked: [] as any[] }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [], getOutboxRelaysMany: async () => new Map() }));
vi.mock('$lib/nostr', () => ({
  userPublickey: writable(''),
  ndk: writable({
    pool: { relays: new Map([['r', { url: 'wss://r.example' }]]) },
    subscribe: (filter: any) => {
      const on: Record<string, (e?: any) => void> = {};
      return {
        on: (name: string, fn: (e?: any) => void) => (on[name] = fn),
        stop: () => {},
        start: () => {
          h.asked.push(filter);
          for (const e of h.answer(filter) ?? []) on.event(e);
          on.eose();
        }
      };
    }
  })
}));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: { fromRelayUrls: (urls: string[]) => urls.map((u) => new URL(u)) },
  NDKSubscriptionCacheUsage: { ONLY_RELAY: 'x' }
}));

import { userPublickey } from '$lib/nostr';
import { customEmojiTags, emojiPacks, loadCustomEmoji } from './customEmojiStore';

const SET = `30030:${YOU}:food`;
const events = [
  { kind: 10030, pubkey: ME, created_at: 1, tags: [['a', SET]] },
  { kind: 30030, pubkey: YOU, created_at: 1, tags: [['d', 'food'], ['emoji', 'soup', 'https://i.example/s.png']] }
];

describe('the signed-in person\'s emoji', () => {
  beforeEach(() => {
    localStorage.clear();
    h.asked = [];
    h.answer = (f: any) => events.filter((e) => f.kinds.includes(e.kind) && f.authors.includes(e.pubkey));
    (userPublickey as any).set('');
    (userPublickey as any).set(ME);
  });

  it('come from their list and the sets in it, once, and are there the next time', async () => {
    await Promise.all([loadCustomEmoji(), loadCustomEmoji()]);
    await loadCustomEmoji();
    expect(h.asked).toHaveLength(2);
    expect(customEmojiTags('a :soup:')).toEqual([['emoji', 'soup', 'https://i.example/s.png', SET]]);
    (userPublickey as any).set('');
    expect(get(emojiPacks)).toEqual([]);
    (userPublickey as any).set(ME);
    expect(get(emojiPacks)[0].emojis[0].shortcode).toBe('soup');
  });

  it('are not another account\'s, even when their answer comes late', async () => {
    const late = loadCustomEmoji();
    (userPublickey as any).set(YOU);
    await late;
    expect(get(emojiPacks)).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it('stay when the relays have nothing to say', async () => {
    await loadCustomEmoji();
    (userPublickey as any).set('');
    (userPublickey as any).set(ME);
    h.answer = () => [];
    await loadCustomEmoji();
    expect(get(emojiPacks)).toHaveLength(1);
    // The list again, changed, and its set missing from the answer.
    (userPublickey as any).set('');
    (userPublickey as any).set(ME);
    const list = { ...events[0], created_at: 2, tags: [...events[0].tags, ['emoji', 'pie', 'https://i.example/p.png']] };
    h.answer = (f: any) => (f.kinds[0] === 10030 ? [events[0], list] : []);
    await loadCustomEmoji();
    expect(get(emojiPacks).map((p) => p.emojis[0].shortcode)).toEqual(['pie', 'soup']);
    expect(customEmojiTags(':soup:')).toHaveLength(1);
  });

  it('are read whatever the list says a relay is', async () => {
    h.answer = (f: any) =>
      f.kinds[0] === 10030 ? [{ ...events[0], tags: [['a', SET, 'wss://[bad'], ['a', SET + '2', 'wss://a b']] }] : [events[1]];
    await loadCustomEmoji();
    expect(get(emojiPacks)).toHaveLength(1);
  });
});
