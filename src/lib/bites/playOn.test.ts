import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

/** Who gets the next Bites without a tap. The mute list is the real one; relays and signer stand in. */

const ME = 'a'.repeat(64);
const relays = vi.hoisted(() => ({
  answer: null as unknown as () => Promise<unknown>,
  decrypt: null as unknown as () => Promise<string | null>
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable(''), ensureNdkConnected: async () => {} };
});
vi.mock('$lib/muteToggle', () => ({ fetchMuteListStrict: () => relays.answer() }));
vi.mock('$lib/ownListEdit', () => ({ editOwnList: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: () => relays.decrypt(),
  detectEncryptionMethod: () => 'nip44'
}));

import { userPublickey } from '$lib/nostr';
import { muteListStore } from '$lib/muteListStore';
import { oneTapIsEnough } from './playOn';

const list = (tags: string[][], content = '') => ({
  status: 'found',
  event: { pubkey: ME, tags, content }
});
const allowed = (reported = false, ownerOnly = false) =>
  oneTapIsEnough({
    signedIn: !!get(userPublickey),
    mutes: get(muteListStore),
    reported,
    ownerOnly
  });
async function signIn(answer: unknown, plain: string | null = null) {
  relays.answer = async () => answer;
  relays.decrypt = async () => plain;
  (userPublickey as Writable<string>).set(ME);
  await muteListStore.load(true);
}

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key)
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  (userPublickey as Writable<string>).set('');
});

describe('signed out', () => {
  it('is enough with nothing reported, and not after a report', () => {
    expect(allowed()).toBe(true);
    expect(allowed(true)).toBe(false);
  });
});

describe('signed in', () => {
  it('is enough with no mute list, or an empty one, and nothing reported', async () => {
    await signIn({ status: 'absent' });
    expect(allowed()).toBe(true);
    expect(allowed(true)).toBe(false);
    expect(allowed(false, true)).toBe(false);
    await signIn(list([]));
    expect(allowed()).toBe(true);
    await signIn(list([], 'sealed'), '[]');
    expect(allowed()).toBe(true);
  });

  for (const [what, tag] of Object.entries({
    person: ['p', 'b'.repeat(64)],
    word: ['word', 'liver'],
    hashtag: ['t', 'bbq'],
    thread: ['e', 'c'.repeat(64)]
  })) {
    it(`is not enough with a muted ${what}, public or private`, async () => {
      await signIn(list([tag]));
      expect(allowed()).toBe(false);
      await signIn(list([], 'sealed'), JSON.stringify([tag]));
      expect(allowed()).toBe(false);
    });
  }

  it('is not enough before the list is asked for, or while it loads', async () => {
    (userPublickey as Writable<string>).set(ME);
    expect(allowed()).toBe(false);
    let answer: (value: unknown) => void = () => {};
    relays.answer = () => new Promise((go) => (answer = go));
    const loading = muteListStore.load();
    await vi.waitFor(() => expect(get(muteListStore).loading).toBe(true));
    expect(allowed()).toBe(false);
    await new Promise((go) => setTimeout(go));
    answer({ status: 'absent' });
    await loading;
    expect(allowed()).toBe(true);
    // Asked again: not until that answer is here.
    const again = muteListStore.load(true);
    expect(allowed()).toBe(false);
    await new Promise((go) => setTimeout(go));
    answer({ status: 'absent' });
    await again;
    expect(allowed()).toBe(true);
  });

  it('is not enough when the list fails to load', async () => {
    await signIn({ status: 'unavailable' });
    expect(allowed()).toBe(false);
    relays.answer = async () => {
      throw new Error('no connection');
    };
    await muteListStore.load(true);
    expect(allowed()).toBe(false);
    // Muting and unmuting someone clears the error, but the list still isn't here.
    muteListStore.applyLocalMute({ pubkey: 'b'.repeat(64) }, true);
    muteListStore.applyLocalMute({ pubkey: 'b'.repeat(64) }, false);
    expect(get(muteListStore).error).toBeNull();
    expect(allowed()).toBe(false);
  });

  it('is not enough with an error, whatever else the list says', async () => {
    await signIn({ status: 'absent' });
    const mutes = { ...get(muteListStore), error: 'no' };
    expect(oneTapIsEnough({ signedIn: true, mutes, reported: false, ownerOnly: false })).toBe(
      false
    );
  });

  it("is not enough when the private part can't be decrypted or read", async () => {
    for (const plain of [null, '', 'not json', 'null']) {
      await signIn(list([], 'sealed'), plain);
      expect(allowed(), String(plain)).toBe(false);
    }
    await signIn(list([], 'sealed'));
    relays.decrypt = async () => {
      throw new Error('denied');
    };
    await muteListStore.load(true);
    expect(allowed()).toBe(false);
  });

  it('is not enough from the moment someone is muted here', async () => {
    await signIn({ status: 'absent' });
    muteListStore.applyLocalMute({ pubkey: 'b'.repeat(64) }, true);
    expect(allowed()).toBe(false);
  });
});
