import { describe, it, expect, vi, beforeEach } from 'vitest';

const ROOT_ID = '1'.repeat(64);
const PARENT_ID = '2'.repeat(64);
const ROOT_AUTHOR = 'a'.repeat(64);
const PARENT_AUTHOR = 'b'.repeat(64);
const RELAY_ROOT = 'wss://root.write.example';
const RELAY_PARENT = 'wss://parent.write.example';
const RELAY_OBSERVED = 'wss://observed.example';

const relayLists = new Map<string, { read: string[]; write: string[] }>();

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    ndkConnected: writable(false),
    userPublickey: writable(''),
    getCurrentRelays: () => ['wss://nos.lol']
  };
});
vi.mock('$lib/relayListCache', () => ({
  normalizeRelayUrl: (u: string) => u.toLowerCase().replace(/\/+$/, ''),
  relayListCache: {
    get: async (pk: string) => relayLists.get(pk) ?? null,
    getMany: async (pks: string[]) =>
      new Map(pks.filter((p) => relayLists.has(p)).map((p) => [p, relayLists.get(p)!]))
  }
}));
vi.mock('$lib/nip89', () => ({
  addClientTagToEvent: vi.fn()
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { SIGNER_WAIT_MS, signerAnswer } from '$lib/signerWait';
import { postComment } from './postComment';

function fakeNdk() {
  return {
    debug: { extend: () => () => {} },
    signer: {
      sign: vi.fn(async () => 'f'.repeat(128)),
      user: vi.fn(async () => ({ pubkey: 'f'.repeat(64) }))
    },
    pool: {
      relays: new Map(),
      getRelay: (url: string) => ({
        url,
        status: 5,
        connect: vi.fn(async () => {}),
        once: vi.fn(),
        removeListener: vi.fn()
      })
    }
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(NDKEvent.prototype, 'publish').mockResolvedValue(new Set([{ url: 'wss://nos.lol' }]) as never);
  relayLists.clear();
  relayLists.set(ROOT_AUTHOR, { read: ['wss://root.read.example'], write: [RELAY_ROOT] });
  relayLists.set(PARENT_AUTHOR, { read: ['wss://parent.read.example'], write: [RELAY_PARENT] });
});

describe('postComment relay hints', () => {
  it('populates NIP-10 root and reply relay hints + 5th-slot author pubkeys from NIP-65 write relays', async () => {
    const { event } = await postComment(fakeNdk() as never, {
      parentEvent: { id: ROOT_ID, kind: 1, pubkey: ROOT_AUTHOR, tags: [] } as never,
      replyTo: {
        id: PARENT_ID,
        kind: 1,
        pubkey: PARENT_AUTHOR,
        tags: [['e', ROOT_ID, '', 'root', ROOT_AUTHOR]]
      } as never,
      content: 'delicious!',
      signingStrategy: 'implicit'
    });

    expect(event.kind).toBe(1);
    expect(event.tags).toEqual([
      ['e', ROOT_ID, RELAY_ROOT, 'root', ROOT_AUTHOR],
      ['e', PARENT_ID, RELAY_PARENT, 'reply', PARENT_AUTHOR],
      ['p', ROOT_AUTHOR],
      ['p', PARENT_AUTHOR]
    ]);
  });

  it('falls back to observed NDK relay when an author has no NIP-65 write relay', async () => {
    relayLists.clear();
    const { event } = await postComment(fakeNdk() as never, {
      parentEvent: {
        id: ROOT_ID,
        kind: 1,
        pubkey: ROOT_AUTHOR,
        tags: [],
        relay: { url: RELAY_OBSERVED }
      } as never,
      content: 'looks great',
      signingStrategy: 'implicit'
    });

    expect(event.tags).toEqual([
      ['e', ROOT_ID, RELAY_OBSERVED, 'root', ROOT_AUTHOR],
      ['p', ROOT_AUTHOR]
    ]);
  });

  it('populates NIP-22 comment reply hints on both uppercase E (backfill) and lowercase e', async () => {
    const { event } = await postComment(fakeNdk() as never, {
      parentEvent: { id: ROOT_ID, kind: 1, pubkey: ROOT_AUTHOR, tags: [] } as never,
      replyTo: {
        id: PARENT_ID,
        kind: 1111,
        pubkey: PARENT_AUTHOR,
        tags: [
          ['E', ROOT_ID, '', ROOT_AUTHOR],
          ['K', '1'],
          ['P', ROOT_AUTHOR]
        ]
      } as never,
      content: 'same!',
      signingStrategy: 'implicit'
    });

    expect(event.kind).toBe(1111);
    expect(event.tags).toEqual([
      ['E', ROOT_ID, RELAY_ROOT, ROOT_AUTHOR],
      ['K', '1'],
      ['P', ROOT_AUTHOR],
      ['e', PARENT_ID, RELAY_PARENT, PARENT_AUTHOR],
      ['k', '1111'],
      ['p', PARENT_AUTHOR]
    ]);
  });

  it('populates NIP-22 addressable recipe comment hints from the recipe author write relay', async () => {
    const { event } = await postComment(fakeNdk() as never, {
      parentEvent: {
        id: ROOT_ID,
        kind: 30023,
        pubkey: ROOT_AUTHOR,
        tags: [['d', 'tacos']]
      } as never,
      content: 'made these tonight!',
      signingStrategy: 'implicit'
    });

    expect(event.kind).toBe(1111);
    expect(event.tags).toEqual([
      ['A', `30023:${ROOT_AUTHOR}:tacos`, RELAY_ROOT],
      ['K', '30023'],
      ['P', ROOT_AUTHOR, RELAY_ROOT],
      ['a', `30023:${ROOT_AUTHOR}:tacos`, RELAY_ROOT],
      ['k', '30023'],
      ['p', ROOT_AUTHOR, RELAY_ROOT],
      ['e', ROOT_ID, RELAY_ROOT, ROOT_AUTHOR]
    ]);
  });

  it('aborts before signing when beforeSign rejects', async () => {
    await expect(
      postComment(fakeNdk() as never, {
        parentEvent: { id: ROOT_ID, kind: 1, pubkey: ROOT_AUTHOR, tags: [] } as never,
        content: 'should not send',
        signingStrategy: 'explicit-with-timeout',
        beforeSign: async () => {
          throw new Error('Account changed before signing. Your draft is saved.');
        }
      })
    ).rejects.toThrow(/Account changed before signing/);
  });

  it('gives up on a signer that never answers, and publishes nothing if it answers later', async () => {
    vi.useFakeTimers();
    try {
      const ndk = { ...fakeNdk(), assertSigner: () => {} };
      let answer: (sig: string) => void = () => {};
      ndk.signer.sign = vi.fn(() => new Promise<string>((done) => (answer = done)));
      const posting = postComment(ndk as never, {
        parentEvent: { id: ROOT_ID, kind: 1, pubkey: ROOT_AUTHOR, tags: [] } as never,
        content: 'should not send',
        askSigner: signerAnswer
      }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(SIGNER_WAIT_MS + 1000);
      expect(await posting).toMatchObject({ code: 'sign-failed', cause: { name: 'SignerSilentError' } });
      expect(ndk.signer.sign).toHaveBeenCalledTimes(1);
      answer('f'.repeat(128));
      await vi.advanceTimersByTimeAsync(1000);
      expect(NDKEvent.prototype.publish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
