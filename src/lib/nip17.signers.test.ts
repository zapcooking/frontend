import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';

/**
 * What each kind of login actually sends, with the real encryptionService. Its
 * encrypt() falls back to NIP-04, and a NIP-17 message sealed with NIP-04 can't
 * be opened, with no error for either person.
 */

type Template = { kind: number; content: string; tags: string[][]; created_at: number };
type Raw = Template & { pubkey: string };

interface Harness {
  ndk: { signer: unknown; fetchEvents: unknown };
  authMethod: string | null;
  user: string;
  sign: (event: Template) => Raw;
  published: Raw[];
  sentTo: string[][];
  nip46Encrypt: (to: string, text: string) => Promise<string>;
}

const h: Harness = vi.hoisted(
  () =>
    ({ ndk: { signer: null, fetchEvents: null }, published: [], sentTo: [] }) as unknown as Harness
);

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/nostr', async () => {
  const { readable, writable } = await import('svelte/store');
  return {
    ndk: writable(h.ndk),
    ndkReady: Promise.resolve(),
    userPublickey: readable('', (set) => set(h.user)),
    ensureNdkConnected: async () => {}
  };
});
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: h.authMethod }) })
}));
vi.mock('$lib/nip46Rpc', () => ({
  nip44EncryptViaNip46: (_signer: unknown, to: string, text: string) => h.nip46Encrypt(to, text),
  nip44DecryptViaNip46: vi.fn()
}));
vi.mock('@nostr-dev-kit/ndk', async () => {
  const actual = (await vi.importActual(
    '@nostr-dev-kit/ndk'
  )) as typeof import('@nostr-dev-kit/ndk');
  class FakeEvent {
    kind = 0;
    content = '';
    tags: string[][] = [];
    created_at = 0;
    raw: Raw | null;
    constructor(_ndk: unknown, raw?: Raw) {
      this.raw = raw ?? null;
    }
    async sign() {
      const { kind, content, tags, created_at } = this;
      this.raw = h.sign({ kind, content, tags, created_at });
    }
    async publish(relaySet: { urls: string[] }) {
      h.published.push(this.raw as Raw);
      h.sentTo.push(relaySet.urls);
    }
    rawEvent() {
      return this.raw;
    }
  }
  return {
    ...actual,
    NDKEvent: FakeEvent,
    NDKRelaySet: { fromRelayUrls: (urls: string[]) => ({ urls }) }
  };
});

import { createDmProtocol } from './dmProtocol';
import { isNip17Supported, PRIVATE_FORMAT_FAILED, sendDirectMessage } from './nip17';

const meKey = generateSecretKey();
const ME = getPublicKey(meKey);
const aliceKey = generateSecretKey();
const ALICE = getPublicKey(aliceKey);

const encrypt44 = async (to: string, text: string) =>
  nip44.v2.encrypt(text, nip44.v2.utils.getConversationKey(meKey, to));
const encrypt04 = async (to: string, text: string) => nip04.encrypt(meKey, to, text);
const refuse = async (): Promise<string> => {
  throw new Error('refused');
};

/** What Alice reads from everything sent to her. Throws if she can't open it. */
function aliceReads(): string[] {
  const open = (from: string, text: string) =>
    JSON.parse(nip44.v2.decrypt(text, nip44.v2.utils.getConversationKey(aliceKey, from)));
  return h.published
    .filter((e) => e.tags.some((t) => t[0] === 'p' && t[1] === ALICE))
    .map((wrap) => {
      const seal = open(wrap.pubkey, wrap.content);
      return open(seal.pubkey, seal.content).content;
    });
}

function useExtension(nostr: unknown) {
  h.authMethod = 'nip07';
  h.ndk.signer = { encrypt: vi.fn() };
  vi.stubGlobal('window', { nostr });
}

function useRemoteSigner(nip44Encrypt: typeof encrypt44, nip04Encrypt: typeof encrypt04) {
  h.authMethod = 'nip46';
  h.nip46Encrypt = nip44Encrypt;
  h.ndk.signer = {
    encrypt: (to: { pubkey: string }, text: string) => nip04Encrypt(to.pubkey, text)
  };
  vi.stubGlobal('window', {});
}

async function defaultFormat() {
  const p = createDmProtocol();
  p.start(ALICE, ME);
  await new Promise((r) => setTimeout(r, 0));
  return get(p);
}

beforeEach(() => {
  h.user = ME;
  h.published = [];
  h.sentTo = [];
  h.sign = (event) => finalizeEvent(event, meKey);
  // Everyone has a NIP-17 inbox.
  h.ndk.fetchEvents = async (f: { kinds: number[] }) =>
    new Set(f.kinds.includes(10050) ? [{ tags: [['relay', 'wss://inbox.example']] }] : []);
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('extension', () => {
  it('with NIP-44: defaults to NIP-17 and the recipient can read it', async () => {
    useExtension({ nip44: { encrypt: encrypt44 }, nip04: { encrypt: encrypt04 } });
    expect(await defaultFormat()).toBe('nip17');
    await sendDirectMessage(ALICE, 'hello');
    expect(aliceReads()).toEqual(['hello']);
    expect(h.published.length).toBe(2); // Alice's, and the sender's own copy
  });

  it('with only NIP-04: defaults to NIP-04, and NIP-17 sends nothing', async () => {
    useExtension({ nip04: { encrypt: encrypt04 } });
    expect(await defaultFormat()).toBe('nip04');
    expect(isNip17Supported().supported).toBe(false);
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow('older encryption');
    expect(h.published).toEqual([]);
  });

  it('that refuses NIP-44: sends nothing and tells the sender', async () => {
    useExtension({ nip44: { encrypt: refuse }, nip04: { encrypt: encrypt04 } });
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(PRIVATE_FORMAT_FAILED);
    expect(h.published).toEqual([]);
  });
});

describe('remote signer', () => {
  it('with NIP-44: the recipient can read it', async () => {
    useRemoteSigner(encrypt44, encrypt04);
    expect(await defaultFormat()).toBe('nip17');
    await sendDirectMessage(ALICE, 'hello');
    expect(aliceReads()).toEqual(['hello']);
  });

  it('that refuses NIP-44: keeps the NIP-17 default, sends nothing and tells the sender', async () => {
    useRemoteSigner(refuse, encrypt04);
    expect(await defaultFormat()).toBe('nip17');
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(PRIVATE_FORMAT_FAILED);
    expect(h.published).toEqual([]);
  });

  it('that refuses both: sends nothing and tells the sender', async () => {
    useRemoteSigner(refuse, refuse);
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(PRIVATE_FORMAT_FAILED);
    expect(h.published).toEqual([]);
  });

  it("still sends the recipient's message when only the sender's own copy fails", async () => {
    useRemoteSigner((to, text) => (to === ME ? refuse() : encrypt44(to, text)), encrypt04);
    await sendDirectMessage(ALICE, 'hello');
    expect(aliceReads()).toEqual(['hello']);
    expect(h.published.length).toBe(1);
  });
});

describe('when auth.nostr1.com is the only inbox', () => {
  it("sends the message and the sender's own copy to each person's read relays", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 25), toFake: ['Date'] });
    try {
      useExtension({ nip44: { encrypt: encrypt44 }, nip04: { encrypt: encrypt04 } });
      h.ndk.fetchEvents = async (f: { kinds: number[]; authors: string[] }) =>
        new Set([
          f.kinds.includes(10050)
            ? { tags: [['relay', 'wss://auth.nostr1.com']] }
            : {
                tags: [
                  ['r', `wss://${f.authors[0] === ALICE ? 'alice' : 'me'}.example`, 'read'],
                  ['r', 'wss://write-only.example', 'write']
                ]
              }
        ]);
      // Still a NIP-17 user: the message must not drop to the older format.
      expect(await defaultFormat()).toBe('nip17');
      await sendDirectMessage(ALICE, 'hello');
      expect(aliceReads()).toEqual(['hello']);
      expect(h.sentTo).toEqual([['wss://alice.example'], ['wss://me.example']]);
    } finally {
      vi.useRealTimers();
    }
  });
});
