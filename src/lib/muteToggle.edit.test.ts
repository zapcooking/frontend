import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type { Writable } from 'svelte/store';
import { EventEmitter } from 'node:events';

/** Mutes from a post or a profile, and Save in the mute list editor, down to the relays. */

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
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => ({}) }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(async (_to: string, plain: string) => ({ ciphertext: `enc:${btoa(plain)}` })),
  decrypt: vi.fn(async (_from: string, cipher: string) => {
    if (!cipher.startsWith('enc:')) throw new Error("can't decrypt");
    return atob(cipher.slice(4));
  }),
  detectEncryptionMethod: () => 'nip44'
}));
const local = vi.hoisted(() => ({ hidden: [] as string[], load: vi.fn() }));
vi.mock('$lib/muteListStore', () => ({
  muteListStore: {
    invalidate: vi.fn(),
    load: local.load,
    applyLocalMute: (t: { pubkey?: string; eventId?: string }) =>
      local.hidden.push((t.pubkey ?? t.eventId)!)
  }
}));

import { ndk, userPublickey } from '$lib/nostr';
import { fetchMuteListStrict, setEventMuted, setPubkeyMuted } from './muteToggle';
import { parseMuteListEvent, saveMuteChanges, type MuteList } from './mutableIntegration';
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
const enc = (tags: unknown) => `enc:${btoa(JSON.stringify(tags))}`;
const privateOf = (e: Signed): string[][] =>
  e.content.startsWith('enc:') ? JSON.parse(atob(e.content.slice(4))) : [];
const PRIVATE = [
  ['p', id(500), 'a reason'],
  ['word', 'secret']
];

/** NDK's own read, as the screen does it, finds `event`. */
const screenFinds = (member: Member, event: Signed) =>
  Object.assign(ndkFor(member), {
    subscribe: () => {
      const sub = Object.assign(new EventEmitter(), { stop: () => {} });
      queueMicrotask(() => {
        sub.emit('event', new NDKEvent(undefined, event));
        sub.emit('eose');
      });
      return sub;
    }
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  local.hidden = [];
  local.load.mockClear();
  await resetNet();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const muteTests = (type: 'p' | 'e', mute: typeof setPubkeyMuted) => (member: Member) => {
  useNdk(ndkFor(member));
  let told = '';
  const entriesOf = (e: Signed) => [...e.tags, ...privateOf(e)];
  return {
    kind: 10000,
    content: enc(PRIVATE),
    addsToContent: true,
    keepsTap: true,
    entry: (n: number) => [type, id(n)],
    add: (n: number) =>
      mute(member.pubkey, id(n), true).catch((e) => {
        told = e.message;
      }),
    load: (event: Signed) => {
      const found = screenFinds(member, event);
      return fetchMuteListStrict(found, member.pubkey);
    },
    shown: () => [
      ...local.hidden,
      ...net.published.flatMap((p) => entriesOf(p.event).map((t) => t[1]))
    ],
    told: () => told,
    unconfirmed: /^Couldn't load your mute list from your relays/,
    signIn: (m: Member) => account.set(m.pubkey),
    entriesOf
  };
};

describe('muting a person', () => ownListTests(muteTests('p', setPubkeyMuted)));
describe('muting a thread', () => ownListTests(muteTests('e', setEventMuted)));

describe('a mute', () => {
  it("hides on this device even when it can't be saved", async () => {
    const member = newMember();
    account.set(member.pubkey);
    useNdk(ndkFor(member));
    for (const url of Object.keys(net.relays)) net.relays[url] = { silent: true };
    await expect(settle(setPubkeyMuted(member.pubkey, id(1), true))).rejects.toThrow();
    expect(local.hidden).toEqual([id(1)]);
  });

  it("is never published as someone else's list", async () => {
    const member = newMember();
    account.set(member.pubkey);
    useNdk(ndkFor(newMember()));
    await expect(settle(setPubkeyMuted(member.pubkey, id(1), true))).rejects.toThrow();
    await expect(settle(setEventMuted(member.pubkey, id(2), true))).rejects.toThrow();
    expect(net.published).toHaveLength(0);
  });

  it("publishes nothing when the private part can't be read", async () => {
    const member = newMember();
    account.set(member.pubkey);
    useNdk(ndkFor(member));
    net.relays[OWN] = { events: [signedList(member, 10000, [], { content: 'unreadable' })] };
    await expect(settle(setPubkeyMuted(member.pubkey, id(1), true))).rejects.toThrow();
    expect(net.published).toHaveLength(0);
  });

  it('is taken off again, and only that one', async () => {
    const member = newMember();
    account.set(member.pubkey);
    useNdk(ndkFor(member));
    const tags = [
      ['p', id(1)],
      ['word', 'x']
    ];
    net.relays[OWN] = { events: [signedList(member, 10000, tags, { content: enc(PRIVATE) })] };
    await settle(setPubkeyMuted(member.pubkey, id(1), false));
    expect(net.published[0].event.tags).toEqual([['word', 'x']]);
    expect(net.published[0].event.content).toBe(enc(PRIVATE));
  });
});

describe('Save in the mute list editor', () => {
  const start = async (tags: string[][], content = '') => {
    const member = newMember();
    account.set(member.pubkey);
    useNdk(ndkFor(member));
    const loaded = signedList(member, 10000, tags, { content });
    net.relays[OWN] = { events: [loaded] };
    const before = await parseMuteListEvent(new NDKEvent(undefined, loaded));
    const save = (change: (l: MuteList) => void) => {
      const after: MuteList = JSON.parse(JSON.stringify(before));
      change(after);
      return settle(saveMuteChanges(before, after, member.pubkey));
    };
    return { member, save };
  };
  const without = (n: number) => (l: MuteList) => {
    l.pubkeys = l.pubkeys.filter((p) => p.value !== id(n));
  };

  it("keeps private mutes this device can't decrypt when a public one is removed", async () => {
    const { save } = await start(
      [
        ['p', id(1)],
        ['p', id(2)]
      ],
      'unreadable bytes'
    );
    await save(without(1));
    expect(net.published[0].event.content).toBe('unreadable bytes');
    expect(net.published[0].event.tags).toEqual([['p', id(2)]]);
  });

  it("refuses, and says so, when the change is to private mutes it can't read", async () => {
    const { save } = await start([['p', id(1)]], 'unreadable bytes');
    await expect(
      save((l) => l.words.push({ type: 'word', value: 'new', private: true }))
    ).rejects.toThrow("Your private mutes can't be read on this device, so nothing was changed.");
    expect(net.published).toHaveLength(0);
  });

  it("keeps tags the editor doesn't show", async () => {
    const { save } = await start([
      ['x-other', 'app', 'data'],
      ['p', id(1)],
      ['client', 'other']
    ]);
    await save(without(1));
    expect(net.published[0].event.tags).toEqual([
      ['x-other', 'app', 'data'],
      ['client', 'other']
    ]);
  });

  it('keeps what another device added after the editor loaded, and shows it', async () => {
    const { member, save } = await start(
      [
        ['p', id(1)],
        ['p', id(2)]
      ],
      enc(PRIVATE)
    );
    const newer = [...PRIVATE, ['e', id(9)]];
    net.relays[OWN].events = [
      signedList(
        member,
        10000,
        [
          ['p', id(1)],
          ['p', id(2)],
          ['p', id(3)]
        ],
        {
          content: enc(newer),
          created_at: 2000
        }
      )
    ];
    const saved = await save(without(1));
    expect(net.published[0].event.tags).toEqual([
      ['p', id(2)],
      ['p', id(3)]
    ]);
    expect(privateOf(net.published[0].event)).toEqual(newer);
    expect(saved.pubkeys.map((p) => p.value)).toEqual([id(2), id(3), id(500)]);
    expect(saved.threads.map((t) => t.value)).toEqual([id(9)]);
  });

  it("publishes nothing when the list can't be read", async () => {
    const { save } = await start([['p', id(1)]]);
    for (const url of Object.keys(net.relays)) net.relays[url] = { silent: true };
    await expect(save(without(1))).rejects.toThrow(/^Couldn't load your mute list/);
    expect(net.published).toHaveLength(0);
  });
});
