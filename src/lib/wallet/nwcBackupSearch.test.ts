import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import { askAgain } from '$lib/askAgain';

// Restoring a wallet that Sidecar or Wisp backed up. Real encryption and a fake
// extension; each relay is a list of events, or 'silent'.

type Ev = { pubkey: string; content: string; tags: string[][]; created_at: number };

const h = vi.hoisted(() => ({
  relays: {} as Record<string, unknown[] | 'silent'>,
  own: { status: 'known', write: [] } as { status: string; write?: string[] },
  asked: [] as string[],
  published: [] as unknown[],
  ndk: {} as Record<string, unknown>
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => ({
  ndk: (await import('svelte/store')).writable(h.ndk),
  ndkReady: Promise.resolve(),
  getCurrentRelays: () => ['wss://app.example']
}));
vi.mock('$lib/savedList', () => ({ discoverOwnWriteRelays: async () => h.own }));
vi.mock('$lib/nip65Routing', () => ({ relaySetForUrls: async (_: unknown, urls: string[]) => urls }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) })
}));

import { clearDecryptCache } from '$lib/encryptionService';
import { hasNwcBackupInNostr, restoreNwcFromAnyApp } from './nwcBackup';

const bytes = (hex: string) => Uint8Array.from(hex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
const SK = '44'.repeat(32);
const ME = getPublicKey(bytes(SK));
const key = nip44.v2.utils.getConversationKey(bytes(SK), ME);
const url = (name: string) => `nostr+walletconnect://${name}?relay=wss://r.example&secret=s`;

const OURS = 'zapcooking-nwc-backup';
const SIDECAR = 'sidecar:nwc-backup';
const WISP = 'nwc-wallet-backup';

const saved = (d: string, text: string, created_at = 1): Ev => ({
  pubkey: ME,
  content: text && nip44.v2.encrypt(text, key),
  tags: [
    ['d', d],
    ['encryption', 'nip44']
  ],
  created_at
});
const extension = vi.fn(async (_: string, ct: string) => nip44.v2.decrypt(ct, key));
const restore = () => restoreNwcFromAnyApp(ME, askAgain());

beforeEach(() => {
  vi.useRealTimers();
  clearDecryptCache();
  extension.mockClear();
  h.asked.length = 0;
  h.relays = { 'wss://app.example': [] };
  h.own = { status: 'known', write: [] };
  h.ndk.signer = {};
  h.ndk.fetchEvents = async (filter: { '#d': string[]; authors: string[] }, _: unknown, set: string[]) => {
    h.asked.push(set[0]);
    const events = h.relays[set[0]];
    if (events === 'silent') return new Promise(() => {});
    return new Set(
      ((events ?? []) as Ev[]).filter((e) => filter['#d'].includes(e.tags[0][1]))
    );
  };
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('window', { nostr: { nip44: { encrypt: vi.fn(), decrypt: extension } } });
});

describe('restoring a wallet backup', () => {
  for (const [d, app] of [
    [SIDECAR, 'Sidecar'],
    [WISP, 'Wisp'],
    [OURS, 'zap.cooking']
  ]) {
    it(`finds one saved by ${app}`, async () => {
      h.relays['wss://app.example'] = [saved(d, url('w'))];
      expect(await restore()).toEqual({ connection: url('w'), app });
    });
  }

  it("looks on the account's own relays, once each", async () => {
    h.own = { status: 'known', write: ['wss://mine.example/', 'wss://app.example/'] };
    h.relays['wss://mine.example/'] = [saved(SIDECAR, url('w'))];
    expect((await restore())?.app).toBe('Sidecar');
    expect(h.asked.sort()).toEqual(['wss://app.example', 'wss://mine.example/']);
  });

  it('prefers our own, even when older, and asks the signer once', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('theirs'), 9), saved(OURS, url('ours'), 1)];
    expect((await restore())?.connection).toBe(url('ours'));
    expect(extension).toHaveBeenCalledTimes(1);
  });

  it('takes the newest of the others', async () => {
    h.relays['wss://app.example'] = [saved(WISP, url('old'), 1), saved(SIDECAR, url('new'), 2)];
    expect((await restore())?.connection).toBe(url('new'));
  });

  it("a deleted backup stays deleted, whatever an older relay kept", async () => {
    h.own = { status: 'known', write: ['wss://mine.example'] };
    h.relays['wss://app.example'] = [saved(SIDECAR, url('gone'), 1)];
    h.relays['wss://mine.example'] = [saved(SIDECAR, '', 2)];
    expect(await restore()).toBeNull();
    const marked = saved(WISP, 'x', 3);
    marked.tags.push(['deleted', 'true']);
    h.relays['wss://mine.example'] = [saved(SIDECAR, '', 2), marked];
    expect(await restore()).toBeNull();
    expect(extension).not.toHaveBeenCalled();
  });

  it('skips one that holds no wallet connection', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, 'hello', 2), saved(WISP, url('w'), 1)];
    expect((await restore())?.app).toBe('Wisp');
  });

  it("ignores another account's record", async () => {
    h.relays['wss://app.example'] = [{ ...saved(SIDECAR, url('w')), pubkey: 'f'.repeat(64) }];
    expect(await restore()).toBeNull();
  });

  it('a decline ends it, and the next tap asks again', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('a'), 2), saved(WISP, url('b'), 1)];
    extension.mockRejectedValueOnce(new Error('You rejected this request'));
    await expect(restore()).rejects.toThrow('rejected');
    expect(extension).toHaveBeenCalledTimes(1);
    expect((await restore())?.connection).toBe(url('a'));
  });
});

describe('when some relays do not answer', () => {
  /** Until the silent relay has been asked: from then on, only its timeout matters. */
  const asked = (times: number) =>
    vi.waitFor(() =>
      expect(h.asked.filter((u: string) => u === 'wss://dead.example')).toHaveLength(times)
    );

  it('says so instead of "no backup", for both the hint and Restore', async () => {
    vi.useFakeTimers();
    h.own = { status: 'known', write: ['wss://dead.example'] };
    h.relays['wss://dead.example'] = 'silent';
    const tried = expect(restore()).rejects.toThrow("some relays didn't answer");
    await asked(1);
    await vi.advanceTimersByTimeAsync(6100);
    await tried;
    const hint = hasNwcBackupInNostr(ME);
    await asked(2);
    await vi.advanceTimersByTimeAsync(6100);
    expect(await hint).toBeNull();
  });

  it('still restores what the others have, and the hint does not wait for it', async () => {
    vi.useFakeTimers();
    h.own = { status: 'known', write: ['wss://dead.example'] };
    h.relays['wss://dead.example'] = 'silent';
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    const hint = hasNwcBackupInNostr(ME);
    await asked(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await hint).toBe(true);
    const restored = restore();
    await asked(2);
    await vi.advanceTimersByTimeAsync(6100);
    expect((await restored)?.app).toBe('Sidecar');
  });

  it("an unreadable relay list isn't proof either", async () => {
    h.own = { status: 'unknown' };
    expect(await hasNwcBackupInNostr(ME)).toBeNull();
    h.own = { status: 'known', write: [] };
    expect(await hasNwcBackupInNostr(ME)).toBe(false);
    expect(extension).not.toHaveBeenCalled();
  });
});
