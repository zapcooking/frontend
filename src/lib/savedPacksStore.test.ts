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

import { ndk, userPublickey } from '$lib/nostr';
import { savedPacksStore, type PackSaveResult } from './savedPacksStore';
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
const AUTHOR = 'c'.repeat(64);
const D = 'zapcooking-saved-packs';
const aTag = (n: number) => `30004:${AUTHOR}:pack-${n}`;
const pack = (n: number) =>
  ({ kind: 30004, pubkey: AUTHOR, tags: [['d', `pack-${n}`]] }) as unknown as NDKEvent;
const shown = () => get(savedPacksStore).saved;

/** NDK's own read, as the screen does it: finds `event`, or nothing. */
const screenFinds = (member: Member, event?: Signed) =>
  Object.assign(ndkFor(member), {
    fetchEvent: async () => (event ? new NDKEvent(undefined, event) : null)
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  savedPacksStore.reset();
  await resetNet();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('saved packs', () => {
  ownListTests((member) => {
    useNdk(screenFinds(member));
    let result: PackSaveResult = { ok: true };
    return {
      kind: 30003,
      dTag: D,
      content: 'private packs',
      entry: (n) => ['a', aTag(n)],
      add: async (n) => (result = await savedPacksStore.save(pack(n))),
      load: (event) => {
        useNdk(screenFinds(member, event));
        return savedPacksStore.load(true);
      },
      shown,
      told: () => (result.ok ? '' : String(result.message)),
      unconfirmed: /^Couldn't load your saved packs from your relays, so nothing was changed\./,
      signIn: (m) => account.set(m.pubkey)
    };
  });

  const start = (event?: Signed, member = newMember()) => {
    useNdk(screenFinds(member, event));
    account.set(member.pubkey);
    return member;
  };

  it('starts a new list with its name', async () => {
    start();
    await settle(savedPacksStore.save(pack(1)));
    expect(net.published[0].event.tags.slice(0, 5)).toEqual([
      ['d', D],
      ['title', 'Saved Recipe Packs'],
      ['t', 'recipe-pack'],
      ['t', 'zap-cooking'],
      ['a', aTag(1)]
    ]);
  });

  it('unsaves one pack and keeps the rest, also packs the screen never had', async () => {
    const member = newMember();
    const tags = [
      ['d', D],
      ['a', aTag(1), 'wss://hint'],
      ['image', 'x'],
      ['a', aTag(2)]
    ];
    start(signedList(member, 30003, tags), member);
    net.relays[OWN] = {
      events: [
        signedList(member, 30003, [...tags, ['a', aTag(3)]], {
          content: 'secret',
          created_at: 2000
        })
      ]
    };
    expect(await settle(savedPacksStore.unsave(pack(2)))).toEqual({ ok: true });
    expect(net.published[0].event.tags).toEqual([...tags.slice(0, 3), ['a', aTag(3)]]);
    expect(net.published[0].event.content).toBe('secret');
    expect(shown()).toEqual([aTag(1), aTag(3)]);
  });

  it("saves nothing for an account that signs in while the first one's list loads", async () => {
    start();
    const saving = savedPacksStore.save(pack(1));
    account.set(newMember().pubkey);
    expect((await settle(saving)).ok).toBe(false);
    expect(net.asked).toHaveLength(0);
    expect(net.published).toHaveLength(0);
  });

  it('puts a pack back on screen when unsaving it fails', async () => {
    const member = newMember();
    start(
      signedList(member, 30003, [
        ['d', D],
        ['a', aTag(1)]
      ]),
      member
    );
    for (const url of Object.keys(net.relays)) net.relays[url] = { silent: true };
    const unsaved = savedPacksStore.unsave(pack(1));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(shown()).toEqual([]);
    expect((await settle(unsaved)).ok).toBe(false);
    expect(shown()).toEqual([aTag(1)]);
  });
});
