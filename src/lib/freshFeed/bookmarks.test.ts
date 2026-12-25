import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { get, type Writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const { APP } = await import('../ownListEdit.testnet');
  return { userPublickey: writable(''), ndk: writable(null), getCurrentRelays: () => APP };
});
vi.mock('$lib/relayListCache', () => ({
  relayListCache: {
    get: async () => {
      const { net } = await import('../ownListEdit.testnet');
      return net.ownWrite && { read: [], write: net.ownWrite };
    }
  }
}));

import { userPublickey } from '$lib/nostr';
import { bookmarks, loadBookmarks, setBookmarked } from './social';
import {
  net,
  ndkFor,
  newMember,
  ownListTests,
  resetNet,
  settle,
  signedList
} from '../ownListEdit.testkit';

const account = userPublickey as Writable<string>;
const id = (n: number) => String(n).padStart(64, '0');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await resetNet();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Fresh's bookmarks", () => {
  ownListTests((member) => {
    const ndk = ndkFor(member) as { fetchEvents: () => Promise<Set<NDKEvent>> };
    let told = '';
    return {
      kind: 10003,
      content: 'private bookmarks',
      entry: (n) => ['e', id(n)],
      add: (n) =>
        setBookmarked(ndk as never, member.pubkey, ['e', id(n)], true).catch((e) => {
          told = e.message;
        }),
      load: (event) => {
        ndk.fetchEvents = async () => new Set([new NDKEvent(undefined, event)]);
        return loadBookmarks(ndk as never, member.pubkey);
      },
      shown: () => (get(bookmarks) ?? []).map((t) => t[1]),
      told: () => told,
      unconfirmed: /^Couldn't load your bookmarks from your relays, so nothing was changed\./,
      signIn: (m) => account.set(m.pubkey)
    };
  });

  it('removes one bookmark and keeps the rest', async () => {
    const member = newMember();
    account.set(member.pubkey);
    const tags = [
      ['e', id(1), 'wss://hint'],
      ['a', '30023:x:y'],
      ['e', id(2)],
      ['word', 'z']
    ];
    Object.values(net.relays)[0].events = [signedList(member, 10003, tags, { content: 'secret' })];
    await settle(setBookmarked(ndkFor(member), member.pubkey, ['e', id(2)], false));
    expect(net.published[0].event.tags).toEqual([tags[0], tags[1], tags[3]]);
    expect(net.published[0].event.content).toBe('secret');
  });

  it('shows what the relays have when the post was already bookmarked elsewhere', async () => {
    const member = newMember();
    account.set(member.pubkey);
    const tags = [
      ['e', id(1)],
      ['e', id(2)]
    ];
    Object.values(net.relays)[0].events = [signedList(member, 10003, tags)];
    await settle(setBookmarked(ndkFor(member), member.pubkey, ['e', id(2)], true));
    expect(net.published).toHaveLength(0);
    expect(get(bookmarks)).toEqual(tags);
  });
});
