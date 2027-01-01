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
  setUser: (pubkey: string) => void;
  sign: (event: Template) => Raw | Promise<Raw>;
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
  const { writable } = await import('svelte/store');
  const user = writable('');
  h.setUser = (pubkey) => user.set((h.user = pubkey));
  return {
    ndk: writable(h.ndk),
    ndkReady: Promise.resolve(),
    userPublickey: user,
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
      this.raw = await h.sign({ kind, content, tags, created_at });
    }
    async publish(relaySet?: { urls: string[] }) {
      h.published.push(this.raw as Raw);
      h.sentTo.push(relaySet?.urls ?? []);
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
import {
  ACCOUNT_CHANGED,
  clearUnwrapCache,
  decryptNip04Event,
  isNip17Supported,
  LOGIN_SILENT,
  LOOKUP_SILENT,
  PRIVATE_FORMAT_FAILED,
  sendDirectMessage,
  sendNip04DirectMessage,
  unwrapGiftWrap
} from './nip17';
import { ownCopiesDone, retryOwnCopy, saveOwnCopy, unsavedCopies } from './ownCopy';
import { noteTabAccount, watchOtherTabs } from './otherTabAccount';

const meKey = generateSecretKey();
const ME = getPublicKey(meKey);
const aliceKey = generateSecretKey();
const ALICE = getPublicKey(aliceKey);
const bobKey = generateSecretKey();
const BOB = getPublicKey(bobKey);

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
  h.setUser(''); // forgets the last test's unsaved copies
  h.setUser(ME);
  noteTabAccount(ME);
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
afterEach(async () => {
  await ownCopiesDone(1000); // or it lands in the next test
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('extension', () => {
  it('with NIP-44: defaults to NIP-17 and the recipient can read it', async () => {
    useExtension({ nip44: { encrypt: encrypt44 }, nip04: { encrypt: encrypt04 } });
    expect(await defaultFormat()).toBe('nip17');
    await sendDirectMessage(ALICE, 'hello');
    expect(aliceReads()).toEqual(['hello']);
    await ownCopiesDone(1000);
    expect(h.published.length).toBe(2); // Alice's, and the sender's own copy
  });

  it('with only NIP-04: defaults to NIP-04, and NIP-17 sends nothing', async () => {
    useExtension({ nip04: { encrypt: encrypt04 } });
    expect(await defaultFormat()).toBe('nip04');
    expect(isNip17Supported().supported).toBe(false);
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow('older encryption');
    expect(h.published).toEqual([]);
  });

  it("that can't manage NIP-44: sends nothing and tells the sender", async () => {
    const older = vi.fn(encrypt04);
    const fails = () => Promise.reject(new Error('something broke'));
    useExtension({ nip44: { encrypt: fails }, nip04: { encrypt: older } });
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(PRIVATE_FORMAT_FAILED);
    expect(older).not.toHaveBeenCalled(); // no second question for an answer we can't use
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
    await ownCopiesDone(1000);
    expect(aliceReads()).toEqual(['hello']);
    expect(h.published.length).toBe(1);
  });
});

describe("the sender's own copy", () => {
  const never = new Promise<never>(() => {});
  const lookup = (f: { kinds: number[] }) =>
    Promise.resolve(
      new Set(f.kinds.includes(10050) ? [{ tags: [['relay', 'wss://inbox.example']] }] : [])
    );
  /** Who each published event is addressed to. */
  const addressedTo = () => h.published.map((e) => (e.tags[0][1] === ALICE ? 'Alice' : 'me'));
  const states = () => [...get(unsavedCopies).values()].map((c) => c.state);
  /** What a send comes to within `ms`. */
  async function after(ms: number, sending: Promise<unknown>): Promise<string> {
    let result = 'waiting';
    void sending.then(
      () => (result = 'sent'),
      (e) => (result = e.message)
    );
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  }
  /** An extension that answers only the first `n` requests. `wakeUp` answers the rest. */
  function extensionAnswering(n: number) {
    const late: (() => void)[] = [];
    const asked: string[] = [];
    let limit = n;
    const answer = <T>(what: string, make: () => T): T => {
      asked.push(what);
      if (asked.length <= limit) return make();
      return new Promise((resolve) => late.push(() => resolve(make()))) as T;
    };
    const sign = h.sign;
    h.sign = (event) => answer('sign', () => sign(event));
    useExtension({
      nip44: {
        encrypt: (to: string, text: string) => answer('encrypt', () => encrypt44(to, text))
      },
      nip04: { encrypt: (to: string, text: string) => answer('nip04', () => encrypt04(to, text)) }
    });
    return {
      asked,
      wakeUp: () => {
        limit = Infinity;
        late.splice(0).forEach((f) => f());
      }
    };
  }
  beforeEach(() => void vi.useFakeTimers());
  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(300_000);
    vi.useRealTimers();
  });

  for (const answers of [2, 3]) {
    it(`doesn't hold up the send when the extension stops after ${answers} answers`, async () => {
      extensionAnswering(answers);
      expect(await after(0, sendDirectMessage(ALICE, 'hello'))).toBe('sent');
      expect(aliceReads()).toEqual(['hello']);
      expect(states()).toEqual([]);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(states()).toEqual(['failed']);
    });
  }

  it("doesn't hold up the send when the sender's relay lookup never ends", async () => {
    const extension = extensionAnswering(Infinity);
    h.ndk.fetchEvents = (f: { kinds: number[]; authors: string[] }) =>
      f.authors[0] === ME ? never : lookup(f);
    expect(await after(0, sendDirectMessage(ALICE, 'hello'))).toBe('sent');
    await vi.advanceTimersByTimeAsync(21_000);
    expect(states()).toEqual(['failed']);

    // The copy was already made, so trying again asks the extension for nothing.
    h.ndk.fetchEvents = lookup;
    retryOwnCopy([...get(unsavedCopies).keys()][0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(extension.asked).toHaveLength(4);
    expect(addressedTo()).toEqual(['Alice', 'me']);
    expect(states()).toEqual([]);
  });

  it('is all that a retry sends, however often it takes', async () => {
    const extension = extensionAnswering(2);
    await after(61_000, sendDirectMessage(ALICE, 'hello'));
    const [id] = get(unsavedCopies).keys();

    retryOwnCopy(id);
    retryOwnCopy(id); // a second tap
    expect(states()).toEqual(['saving']);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(states()).toEqual(['failed']);
    expect(extension.asked).toHaveLength(4);
    expect(addressedTo()).toEqual(['Alice']);

    extension.wakeUp(); // its late answers come to nothing
    await vi.advanceTimersByTimeAsync(0);
    expect(addressedTo()).toEqual(['Alice']);

    retryOwnCopy(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(states()).toEqual([]);
    expect(addressedTo()).toEqual(['Alice', 'me']);
    const open = (from: string, text: string) =>
      JSON.parse(nip44.v2.decrypt(text, nip44.v2.utils.getConversationKey(meKey, from)));
    const seal = open(h.published[1].pubkey, h.published[1].content);
    expect(open(seal.pubkey, seal.content)).toMatchObject({ id, content: 'hello' });
  });

  it('is forgotten when someone else signs in', async () => {
    extensionAnswering(2);
    await after(61_000, sendDirectMessage(ALICE, 'hello'));
    expect(states()).toEqual(['failed']);
    h.setUser(BOB);
    expect(states()).toEqual([]);
  });

  it("isn't reported to the next account when it fails later", async () => {
    extensionAnswering(2);
    await after(0, sendDirectMessage(ALICE, 'hello'));
    h.setUser(BOB);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(states()).toEqual([]);
  });

  it("isn't published when the account changes during its relay lookup", async () => {
    extensionAnswering(Infinity);
    h.ndk.fetchEvents = (f: { kinds: number[]; authors: string[] }) => {
      if (f.authors[0] === ME) anotherTabSignsInAs(BOB);
      return lookup(f);
    };
    await after(1_000, sendDirectMessage(ALICE, 'hello'));
    expect(addressedTo()).toEqual(['Alice']);
  });

  it('waits its turn behind another copy, and goes ahead when that one fails', async () => {
    let fail = (_: Error) => {};
    const second = vi.fn(async () => {});
    void saveOwnCopy('one', ME, () => new Promise((_, reject) => (fail = reject)));
    void saveOwnCopy('two', ME, second);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second).not.toHaveBeenCalled();
    fail(new Error('silent'));
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toHaveBeenCalledTimes(1);
  });

  for (const [format, send] of [
    ['nip17', sendDirectMessage],
    ['nip04', sendNip04DirectMessage]
  ] as const) {
    it(`is finished before the next ${format} message asks the extension, unless it takes long`, async () => {
      const extension = extensionAnswering(2);
      await after(0, sendDirectMessage(ALICE, 'one'));
      expect(extension.asked).toHaveLength(3);
      const two = send(ALICE, 'two');
      await vi.advanceTimersByTimeAsync(4_900);
      expect(extension.asked).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(200);
      expect(extension.asked).toHaveLength(4);
      extension.wakeUp();
      expect(await after(0, two)).toBe('sent');
    });
  }
});

describe('a message that gets no answer before it is delivered', () => {
  const never = new Promise<never>(() => {});
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  for (const [format, send] of [
    ['nip17', sendDirectMessage],
    ['nip04', sendNip04DirectMessage]
  ] as const) {
    for (const step of ['encrypt', 'sign']) {
      it(`${format}: says so and never goes out, when the login is silent on ${step}`, async () => {
        let answer = () => {};
        const slow =
          <A extends unknown[], T>(f: (...a: A) => T) =>
          (...a: A) =>
            new Promise((resolve) => (answer = () => resolve(f(...a)))) as T;
        const maybe = step === 'encrypt' ? slow : <F>(f: F) => f;
        useExtension({
          nip44: { encrypt: maybe(encrypt44) },
          nip04: { encrypt: maybe(encrypt04) }
        });
        if (step === 'sign') h.sign = slow(h.sign);
        const failed = expect(send(ALICE, 'hello')).rejects.toThrow(LOGIN_SILENT);
        await vi.advanceTimersByTimeAsync(61_000);
        await failed;
        answer();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.published).toEqual([]);
      });
    }
  }

  it('says the same when a remote signer is silent', async () => {
    useRemoteSigner(() => never, encrypt04);
    const failed = expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(LOGIN_SILENT);
    await vi.advanceTimersByTimeAsync(61_000);
    await failed;
  });

  it("says so when the recipient's relays can't be looked up", async () => {
    useExtension({ nip44: { encrypt: encrypt44 }, nip04: { encrypt: encrypt04 } });
    h.ndk.fetchEvents = () => never;
    const failed = expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(LOOKUP_SILENT);
    await vi.advanceTimersByTimeAsync(21_000);
    await failed;
    expect(h.published).toEqual([]);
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
      await ownCopiesDone(1000);
      expect(h.sentTo).toEqual([['wss://alice.example'], ['wss://me.example']]);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** What this tab hears when another tab signs in as `pubkey`. */
let anotherTabSignsInAs: (pubkey: string) => void;
watchOtherTabs({
  addEventListener: (_: string, listener: (e: unknown) => void) => {
    anotherTabSignsInAs = (newValue) =>
      listener({ key: 'nostrcooking_loggedInPublicKey', newValue });
  }
} as never);

describe('when the account changes while a message is being sent', () => {
  /** When this app knows, there's no reason to ask the signer for more. */
  const appKnows = (name: string) => !name.startsWith('the extension');
  const formats = [
    ['nip17', sendDirectMessage],
    ['nip04', sendNip04DirectMessage]
  ] as const;
  const changes: Record<string, () => void> = {
    'the extension switched, and this app does not know': () => {
      h.sign = (event) => ({ ...finalizeEvent(event, bobKey) });
    },
    'the extension switched, and the message still names the sender': () => {
      h.sign = (event) => ({ ...finalizeEvent(event, bobKey), pubkey: ME });
    },
    'another tab signed in as someone else': () => anotherTabSignsInAs(BOB),
    'someone else signed in here': () => noteTabAccount(BOB),
    'this account signed out here': () => {
      noteTabAccount('');
      h.setUser('');
    }
  };
  for (const [format, send] of formats) {
    for (const [name, change] of Object.entries(changes)) {
      for (const moment of ['encrypting', 'signing']) {
        it(`${format}: sends nothing and says why, when ${name}, while ${moment}`, async () => {
          const then = (f: typeof encrypt44) => async (to: string, text: string) => {
            const sealed = await f(to, text);
            if (moment === 'encrypting') change();
            return sealed;
          };
          if (moment === 'signing') {
            h.sign = (event) => {
              h.sign = (e) => finalizeEvent(e, meKey);
              change();
              return h.sign(event);
            };
          }
          useExtension({
            nip44: { encrypt: then(encrypt44) },
            nip04: { encrypt: then(encrypt04) }
          });
          const signs = vi.fn();
          const sign = h.sign;
          if (moment === 'encrypting' && appKnows(name)) {
            h.sign = (event) => (signs(), sign(event));
          }
          await expect(send(ALICE, 'hello')).rejects.toThrow(ACCOUNT_CHANGED);
          expect(h.published).toEqual([]);
          expect(signs).not.toHaveBeenCalled();
        });
      }
    }

    it(`${format}: asks the signer for nothing once this tab is stopped`, async () => {
      const encrypt = vi.fn(encrypt44);
      h.sign = vi.fn(h.sign);
      useExtension({ nip44: { encrypt }, nip04: { encrypt } });
      anotherTabSignsInAs(BOB);
      await expect(send(ALICE, 'hello')).rejects.toThrow(ACCOUNT_CHANGED);
      expect(encrypt).not.toHaveBeenCalled();
      expect(h.sign).not.toHaveBeenCalled();
    });
  }

  it('says so too when the signer then fails', async () => {
    const fails = async () => {
      anotherTabSignsInAs(BOB);
      return refuse();
    };
    useExtension({ nip44: { encrypt: fails }, nip04: { encrypt: encrypt04 } });
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(ACCOUNT_CHANGED);
  });

  it("doesn't ask the next account's signer for the sender's own copy", async () => {
    const encrypt = vi.fn(encrypt44);
    useExtension({ nip44: { encrypt }, nip04: { encrypt: encrypt04 } });
    const { push } = h.published;
    h.published.push = (...events) => {
      noteTabAccount(BOB);
      return push.apply(h.published, events);
    };
    await sendDirectMessage(ALICE, 'hello');
    await ownCopiesDone(1000);
    expect(aliceReads()).toEqual(['hello']);
    expect(encrypt).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when it changes while looking up where to send it', async () => {
    useExtension({ nip44: { encrypt: encrypt44 }, nip04: { encrypt: encrypt04 } });
    h.ndk.fetchEvents = async () => {
      anotherTabSignsInAs(BOB);
      return new Set([{ tags: [['relay', 'wss://inbox.example']] }]);
    };
    await expect(sendDirectMessage(ALICE, 'hello')).rejects.toThrow(ACCOUNT_CHANGED);
    expect(h.published).toEqual([]);
  });
});

describe('a message that arrives while this tab is stopped', () => {
  /** One sent to me in each format, and how this app opens it. */
  async function arrived(): Promise<[string, () => Promise<{ content: string } | null>][]> {
    useExtension({
      nip44: {
        encrypt: encrypt44,
        decrypt: async (from: string, text: string) =>
          nip44.v2.decrypt(text, nip44.v2.utils.getConversationKey(meKey, from))
      },
      nip04: { decrypt: (from: string, text: string) => nip04.decrypt(meKey, from, text) }
    });
    await sendDirectMessage(ALICE, 'hello');
    await ownCopiesDone(1000);
    const wrap = h.published.find((e) => e.tags[0][1] === ME) as never;
    const old = finalizeEvent(
      {
        kind: 4,
        created_at: 1,
        tags: [['p', ME]],
        content: await nip04.encrypt(aliceKey, ME, 'hello')
      },
      aliceKey
    ) as never;
    clearUnwrapCache();
    return [
      ['nip17', () => unwrapGiftWrap(wrap)],
      ['nip04', () => decryptNip04Event(old, ME)]
    ];
  }
  const later = () => new Promise((r) => setTimeout(r, 0));

  it('opens when the tab carries on', async () => {
    for (const [format, open] of await arrived()) {
      anotherTabSignsInAs(BOB);
      let opened: unknown = 'waiting';
      const opening = open().then((m) => (opened = m?.content));
      await later();
      expect(opened, format).toBe('waiting');
      anotherTabSignsInAs(ME);
      await opening;
      expect(opened, format).toBe('hello');
    }
  });

  it('opens then too, when the tab was stopped while opening it', async () => {
    for (const [format, open] of await arrived()) {
      const { nostr } = window as unknown as { nostr: Record<string, { decrypt: unknown }> };
      const real = Object.fromEntries(
        Object.entries(nostr).map(([name, { decrypt }]) => [name, decrypt])
      );
      for (const part of Object.values(nostr)) {
        part.decrypt = async () => {
          anotherTabSignsInAs(BOB);
          throw new Error('wrong account');
        };
      }
      const opening = open();
      await later();
      for (const [name, decrypt] of Object.entries(real)) nostr[name].decrypt = decrypt;
      anotherTabSignsInAs(ME);
      expect((await opening)?.content, format).toBe('hello');
    }
  });

  it('opens on the next sign-in, if someone else signed in while it was being opened', async () => {
    const [[, open]] = await arrived();
    const { nip44: part } = (window as unknown as { nostr: { nip44: { decrypt: unknown } } }).nostr;
    const real = part.decrypt;
    part.decrypt = async () => {
      anotherTabSignsInAs(BOB);
      throw new Error('wrong account');
    };
    const opening = open();
    await later();
    noteTabAccount(BOB);
    expect(await opening).toBeNull();
    part.decrypt = real;
    noteTabAccount(ME);
    expect((await open())?.content).toBe('hello');
  });

  it("isn't opened if someone else signs in here", async () => {
    for (const [format, open] of await arrived()) {
      anotherTabSignsInAs(BOB);
      const opening = open();
      noteTabAccount(BOB);
      expect(await opening, format).toBeNull();
      noteTabAccount(ME);
    }
  });
});
