import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { get, type Writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const { APP } = await import('./ownListEdit.testnet');
  return {
    userPublickey: writable(''),
    ndk: writable(null),
    getCurrentRelays: () => APP,
    ensureNdkConnected: async () => {}
  };
});
vi.mock('$lib/relayListCache', () => ({
  relayListCache: {
    get: async () => {
      const { net } = await import('./ownListEdit.testnet');
      return net.ownWrite && { read: [], write: net.ownWrite };
    }
  }
}));
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));

import { ndk, userPublickey } from '$lib/nostr';
import { showToast } from '$lib/toast';
import { noteBookmarksStore } from './noteBookmarksStore';
import {
  OWN,
  net,
  ndkFor,
  newMember,
  ownListTests,
  resetNet,
  settle,
  signedList,
  type Member,
  type Signed
} from './ownListEdit.testkit';

const account = userPublickey as Writable<string>;
const useNdk = (value: unknown) => (ndk as unknown as Writable<unknown>).set(value);
const id = (n: number) => String(n).padStart(64, '0');

/** NDK's own read, as the screen does it: finds `event`, or nothing. */
const screenFinds = (member: Member, event?: Signed) =>
  Object.assign(ndkFor(member), {
    subscribe: () => ({
      on: (name: string, fn: (e?: NDKEvent) => void) => {
        if (name === 'event' && event) queueMicrotask(() => fn(new NDKEvent(undefined, event)));
        if (name === 'eose') queueMicrotask(() => fn());
      },
      stop: () => {}
    })
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(showToast).mockClear();
  await resetNet();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const shown = () => [...get(noteBookmarksStore).ids];

describe('saved notes', () => {
  ownListTests((member) => {
    useNdk(screenFinds(member));
    return {
      kind: 30003,
      dTag: 'bookmarks',
      content: 'private notes',
      entry: (n) => ['e', id(n)],
      add: (n) => noteBookmarksStore.toggle(id(n)),
      load: (event) => {
        useNdk(screenFinds(member, event));
        return noteBookmarksStore.load();
      },
      shown,
      told: () => String(vi.mocked(showToast).mock.calls.at(-1)?.[1]),
      unconfirmed: /^Couldn't load your saved notes from your relays, so nothing was changed\./,
      signIn: (m) => account.set(m.pubkey)
    };
  });

  const start = (event?: Signed, member = newMember()) => {
    account.set(member.pubkey);
    useNdk(screenFinds(member, event));
    return member;
  };

  it('starts a new list with its name', async () => {
    start();
    await settle(noteBookmarksStore.toggle(id(1)));
    expect(net.published[0].event.tags.slice(0, 3)).toEqual([
      ['d', 'bookmarks'],
      ['title', 'Bookmarks'],
      ['e', id(1)]
    ]);
  });

  it('unsaves one note and keeps the rest, also notes the screen never had', async () => {
    const member = newMember();
    const tags = [
      ['d', 'bookmarks'],
      ['e', id(1), 'wss://hint'],
      ['a', 'x'],
      ['e', id(2)]
    ];
    start(signedList(member, 30003, tags), member);
    const newer = signedList(member, 30003, [...tags, ['e', id(3)]], { created_at: 2000 });
    net.relays[OWN] = { events: [newer] };
    expect(await settle(noteBookmarksStore.toggle(id(2)))).toBe(false);
    expect(net.published[0].event.tags).toEqual([...tags.slice(0, 3), ['e', id(3)]]);
    expect(shown()).toEqual([id(1), id(3)]);
  });

  it('shows a tap at once, and one that fails leaves the other alone', async () => {
    start();
    await settle(noteBookmarksStore.load());
    // No relay answers any more once the first one is saved.
    net.duringRead = () => {
      if (net.published.length) for (const r of Object.values(net.relays)) r.silent = true;
    };
    const first = noteBookmarksStore.toggle(id(1));
    const second = noteBookmarksStore.toggle(id(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(shown()).toEqual([id(1), id(2)]);
    await settle(first);
    expect(shown()).toEqual([id(1), id(2)]);
    await settle(second);
    expect(shown()).toEqual([id(1)]);
  });

  it('only shows a note as saved when it already was, on another device', async () => {
    const member = start();
    net.relays[OWN] = {
      events: [
        signedList(member, 30003, [
          ['d', 'bookmarks'],
          ['e', id(1)],
          ['e', id(2)]
        ])
      ]
    };
    expect(await settle(noteBookmarksStore.toggle(id(1)))).toBe(true);
    expect(net.published).toHaveLength(0);
    expect(shown()).toEqual([id(1), id(2)]);
  });
});
