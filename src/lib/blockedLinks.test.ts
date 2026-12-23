import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import NDK, { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
import { BLOCKED_PUBKEYS, blockedEventIds, dropBlockedEvents } from './blockedAccounts';
import { isBlockedLink } from './blockedLinks';
import { fetchProfilesForOg } from './profileBatchOg.server';
import {
  resolveNoteOgMeta,
  resolveProfileOgMeta,
  resolveRecipeOgMeta
} from './recipeOgHtml.server';
import { FALLBACK_NOTE_OG } from './noteOg.server';
import { FALLBACK_PROFILE_OG } from './profileOg.server';
import { FALLBACK_RECIPE_OG } from './recipeOgMeta';

const COOK = 'a'.repeat(64);
const ID = 'f'.repeat(64);
const none: ReadonlySet<string> = new Set();
const links = (pubkey: string) => {
  const naddr = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'soup' });
  const npub = nip19.npubEncode(pubkey);
  return [
    `/user/${npub}`,
    `/user/${npub}/recipes`,
    `/user/${pubkey}`,
    `/${npub}`,
    `/${nip19.nprofileEncode({ pubkey })}`,
    `/${nip19.neventEncode({ id: ID, author: pubkey })}`,
    ...['r', 'recipe', 'reads', 'pack', 'list', 'fork'].map((page) => `/${page}/${naddr}`),
    `/market/kitchen/${npub}`,
    `/live/${nip19.naddrEncode({ kind: 30311, pubkey, identifier: 'stream' })}`,
    `/nostr:${npub}`,
    `/nostr%3A${npub}`,
    `/live/nostr:${naddr}`
  ];
};

describe('links to a blocked account', () => {
  it('are recognised from the link alone', () => {
    for (const pubkey of BLOCKED_PUBKEYS) {
      for (const link of links(pubkey))
        expect([link, isBlockedLink(link, none)]).toEqual([link, true]);
    }
  });

  it('leave everyone else and ordinary pages alone', () => {
    const others = [...links(COOK), '/', '/feed', '/tag/soup', `/${ID}`, '/npub1notreal', '/a/b'];
    for (const link of others) expect([link, isBlockedLink(link, none)]).toEqual([link, false]);
  });

  it('that hold only a post id are recognised once the post was dropped', () => {
    const note = nip19.noteEncode(ID);
    const bare = [`/${ID}`, `/${note}`, `/nostr:${note}`, `/${nip19.neventEncode({ id: ID })}`];
    for (const link of bare) expect(isBlockedLink(link, get(blockedEventIds))).toBe(false);
    dropBlockedEvents(NDKSubscription);
    const ndk = new NDK({ explicitRelayUrls: [] });
    const [pubkey] = BLOCKED_PUBKEYS;
    const post = { id: ID, pubkey, kind: 1, created_at: 1, tags: [], content: 'made-up', sig: '' };
    new NDKSubscription(ndk, { ids: [ID] }).eventReceived(new NDKEvent(ndk, post), undefined, true);
    for (const link of bare) expect(isBlockedLink(link, get(blockedEventIds))).toBe(true);
  });
});

describe('link previews', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Every relay answers everything with this account's events. */
  function relaysAnswerWith(pubkey: string) {
    const asked: unknown[] = [];
    class Relay {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (m: { data: string }) => void;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      send(raw: string) {
        const [type, sub, filter] = JSON.parse(raw);
        if (type !== 'REQ') return;
        asked.push(filter);
        const kind = filter.kinds?.[0] ?? 1;
        const content = kind === 0 ? '{"name":"Made-up name","about":"x"}' : 'Made-up post';
        const event = {
          id: ID,
          pubkey,
          kind,
          created_at: 1,
          tags: [
            ['d', 'soup'],
            ['title', 'Made-up title']
          ],
          content,
          sig: ''
        };
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify(['EVENT', sub, event]) });
          this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) });
        });
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', Relay);
    return asked;
  }

  it('show the generic card for a blocked account and never ask for its profile', async () => {
    const [pubkey] = BLOCKED_PUBKEYS;
    const asked = relaysAnswerWith(pubkey);
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'soup' });
    expect(await resolveProfileOgMeta(nip19.npubEncode(pubkey))).toBe(FALLBACK_PROFILE_OG);
    expect(await resolveRecipeOgMeta(naddr)).toBe(FALLBACK_RECIPE_OG);
    expect(await fetchProfilesForOg([pubkey], 200)).toEqual({});
    expect(asked).toEqual([]);
    expect(await resolveNoteOgMeta(nip19.noteEncode(ID))).toBe(FALLBACK_NOTE_OG);
    expect(asked.length).toBeGreaterThan(0);
  });

  it('still show another cook', async () => {
    relaysAnswerWith(COOK);
    const other = nip19.noteEncode('d'.repeat(64));
    expect((await resolveNoteOgMeta(other)).description).toContain('Made-up post');
    expect((await resolveProfileOgMeta(nip19.npubEncode(COOK))).ogTitle).toBe('Made-up name');
  });
});
