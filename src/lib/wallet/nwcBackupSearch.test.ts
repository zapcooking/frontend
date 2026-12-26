import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import { useWebSocketImplementation } from 'nostr-tools/relay';
import { askAgain } from '$lib/askAgain';

// Restoring a wallet that Sidecar or Wisp backed up. Real encryption and relay
// client, over a fake socket and a fake extension. Each relay is a list of
// events, or how it fails.

const h = vi.hoisted(() => ({
  relays: {} as Record<string, unknown[] | 'silent' | 'refuses'>,
  own: { status: 'known', write: [] } as { status: string; write?: string[] },
  asked: [] as string[],
  method: 'nip07',
  bunker: (): Promise<string> => Promise.reject(new Error('unused')),
  ndk: { signer: {} } as Record<string, unknown>
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => ({
  ndk: (await import('svelte/store')).writable(h.ndk),
  ndkReady: Promise.resolve(),
  getCurrentRelays: () => ['wss://app.example']
}));
vi.mock('$lib/savedList', () => ({ discoverOwnWriteRelays: async () => h.own }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: h.method }) })
}));
vi.mock('$lib/nip46Rpc', () => ({
  nip44EncryptViaNip46: vi.fn(),
  nip44DecryptViaNip46: () => h.bunker()
}));

import { clearDecryptCache } from '$lib/encryptionService';
import {
  hasNwcBackupInNostr,
  isNwcConnectionBackedUp,
  restoreNwcFromAnyApp,
  restoreNwcFromNostr
} from './nwcBackup';

class Socket {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (m: { data: string }) => void;
  name: string;
  constructor(address: string) {
    this.name = address.replace(/\/$/, '');
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text: string) {
    const [type, id, filter] = JSON.parse(text);
    if (type !== 'REQ') return;
    h.asked.push(this.name);
    const say = (...m: unknown[]) => this.onmessage?.({ data: JSON.stringify(m) });
    const has = h.relays[this.name] ?? [];
    if (has === 'silent') return;
    if (has === 'refuses') return say('CLOSED', id, 'auth-required: sign in first');
    for (const e of has as Ev[]) if (filter['#d'].includes(e.tags[0][1])) say('EVENT', id, e);
    say('EOSE', id);
  }
  close() {
    this.readyState = 3;
  }
}
useWebSocketImplementation(Socket);

const bytes = (hex: string) => Uint8Array.from(hex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
const SK = '44'.repeat(32);
const ME = getPublicKey(bytes(SK));
const key = nip44.v2.utils.getConversationKey(bytes(SK), ME);
const url = (name: string) => `nostr+walletconnect://${name}?relay=wss://r.example&secret=s`;

const OURS = 'zapcooking-nwc-backup';
const SIDECAR = 'sidecar:nwc-backup';
const WISP = 'nwc-wallet-backup';

const saved = (d: string, text: string, created_at = 1, more: string[][] = [], sk = SK) =>
  finalizeEvent(
    {
      kind: 30078,
      content: text && nip44.v2.encrypt(text, key),
      tags: [['d', d], ['encryption', 'nip44'], ...more],
      created_at
    },
    bytes(sk)
  );
type Ev = ReturnType<typeof saved>;
const extension = vi.fn(async (_: string, ct: string) => nip44.v2.decrypt(ct, key));
const restore = () => restoreNwcFromAnyApp(ME, askAgain());

beforeEach(() => {
  vi.useRealTimers();
  clearDecryptCache();
  extension.mockReset();
  extension.mockImplementation(async (_: string, ct: string) => nip44.v2.decrypt(ct, key));
  h.asked.length = 0;
  h.method = 'nip07';
  h.relays = { 'wss://app.example': [] };
  h.own = { status: 'known', write: [] };
  h.ndk.signer = {};
  h.ndk.fetchEvents = () => Promise.reject(new Error('not through NDK'));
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
      expect(await restore()).toEqual({ connection: url('w'), app, complete: true });
    });
  }

  it("looks on the account's own relays, once each", async () => {
    h.own = { status: 'known', write: ['wss://mine.example/', 'wss://app.example/'] };
    h.relays['wss://mine.example'] = [saved(SIDECAR, url('w'))];
    expect((await restore())?.app).toBe('Sidecar');
    expect(h.asked.sort()).toEqual(['wss://app.example', 'wss://mine.example']);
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

  it('a deleted backup stays deleted, whatever an older relay kept', async () => {
    h.own = { status: 'known', write: ['wss://mine.example'] };
    h.relays['wss://app.example'] = [saved(SIDECAR, url('gone'), 1)];
    h.relays['wss://mine.example'] = [saved(SIDECAR, '', 2)];
    expect(await restore()).toBeNull();
    const marked = saved(WISP, 'x', 3, [['deleted', 'true']]);
    h.relays['wss://mine.example'] = [saved(SIDECAR, '', 2), marked];
    expect(await restore()).toBeNull();
    expect(extension).not.toHaveBeenCalled();
  });

  it('skips one that holds no wallet connection', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, 'hello', 2), saved(WISP, url('w'), 1)];
    expect((await restore())?.app).toBe('Wisp');
  });

  it("ignores another account's record", async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'), 1, [], '55'.repeat(32))];
    expect(await restore()).toBeNull();
  });

  it('a decline ends it, and the next tap asks again', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('a'), 2), saved(WISP, url('b'), 1)];
    extension.mockRejectedValueOnce(new Error('You rejected this request'));
    await expect(restore()).rejects.toThrow('rejected');
    expect(extension).toHaveBeenCalledTimes(1);
    expect((await restore())?.connection).toBe(url('a'));
  });

  it('a decline in a remote signer is not taken to the extension', async () => {
    h.method = 'nip46';
    h.relays['wss://app.example'] = [saved(OURS, url('a'), 2), saved(WISP, url('b'), 1)];
    h.bunker = () => Promise.reject(new Error('request rejected'));
    await expect(restore()).rejects.toThrow('rejected');
    expect(extension).not.toHaveBeenCalled();
  });

  it("another app's backup is never taken to the extension of a remote-signer session", async () => {
    h.method = 'nip46';
    h.relays['wss://app.example'] = [saved(SIDECAR, url('a'))];
    h.bunker = () => Promise.reject(new Error('bad MAC'));
    await expect(restore()).rejects.toThrow();
    expect(extension).not.toHaveBeenCalled();
  });

  it('no answer from the signer ends it too', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('a'), 2), saved(WISP, url('b'), 1)];
    extension.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const tried = expect(restore()).rejects.toThrow('timed out');
    await vi.waitFor(() => expect(extension).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(15100);
    await tried;
    expect(extension).toHaveBeenCalledTimes(1);
  });

  it('the restore at sign-in asks for our own backup only', async () => {
    const fetchEvents = vi.fn(async (_: { '#d': string[] }) => new Set());
    h.ndk.fetchEvents = fetchEvents;
    expect(await restoreNwcFromNostr(ME)).toBeNull();
    expect(fetchEvents.mock.calls[0][0]['#d']).toEqual([OURS]);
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

  it('a relay that refuses to answer has not said there is none', async () => {
    h.own = { status: 'known', write: ['wss://dead.example'] };
    h.relays['wss://dead.example'] = 'refuses';
    expect(await hasNwcBackupInNostr(ME)).toBeNull();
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

  it('a deleted backup can come back then, so it says that not every relay answered', async () => {
    h.own = { status: 'known', write: ['wss://mine.example'] };
    h.relays['wss://app.example'] = [saved(SIDECAR, url('gone'), 1)];
    h.relays['wss://mine.example'] = 'refuses';
    expect(await restore()).toMatchObject({ app: 'Sidecar', complete: false });
    h.relays['wss://mine.example'] = [];
    expect(await restore()).toMatchObject({ app: 'Sidecar', complete: true });
  });

  it('one under an old key is saved again only when told to, so Cancel publishes nothing', async () => {
    const OLD = '55'.repeat(32);
    const oldKey = nip44.v2.utils.getConversationKey(bytes(OLD), ME);
    const stored = (name: string) => (name === 'nostrcooking_privateKey' ? OLD : null);
    vi.stubGlobal('localStorage', { getItem: stored, setItem() {}, removeItem() {} });
    const encrypt = async (_: string, text: string) => nip44.v2.encrypt(text, key);
    vi.stubGlobal('window', { nostr: { nip44: { encrypt, decrypt: extension } } });
    vi.spyOn(NDKEvent.prototype, 'sign').mockResolvedValue('signature');
    const publish = vi.spyOn(NDKEvent.prototype, 'publish').mockResolvedValue(new Set());
    const tags = [
      ['d', OURS],
      ['encryption', 'nip44']
    ];
    const content = nip44.v2.encrypt(url('gone'), oldKey);
    h.relays['wss://app.example'] = [
      finalizeEvent({ kind: 30078, created_at: 1, tags, content }, bytes(SK))
    ];
    h.own = { status: 'known', write: ['wss://mine.example'] };
    h.relays['wss://mine.example'] = 'refuses';
    expect(await restore()).toMatchObject({ connection: url('gone'), complete: false });
    h.relays['wss://mine.example'] = [];
    const restored = await restore();
    expect(restored).toMatchObject({ connection: url('gone'), complete: true });
    expect(publish).not.toHaveBeenCalled();
    await restored?.saveAgain?.();
    expect(publish).toHaveBeenCalledTimes(1);
    // The restore at sign-in has nobody to ask, and saves it at once.
    h.ndk.fetchEvents = async () => new Set(h.relays['wss://app.example']);
    expect(await restoreNwcFromNostr(ME)).toBe(url('gone'));
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("an unreadable relay list isn't proof either", async () => {
    h.own = { status: 'unknown' };
    expect(await hasNwcBackupInNostr(ME)).toBeNull();
    h.own = { status: 'known', write: [] };
    expect(await hasNwcBackupInNostr(ME)).toBe(false);
    expect(extension).not.toHaveBeenCalled();
  });
});

describe('the "isn\'t in your backups" warning', () => {
  const NSEC = () => {
    h.method = 'nsec';
    h.ndk.signer = { privateKey: SK };
  };

  it('stays away after a restore from another app, without asking the extension', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBeNull();
    expect(extension).not.toHaveBeenCalled();
  });

  it('with the key at hand, looks for this wallet in every backup', async () => {
    NSEC();
    h.relays['wss://app.example'] = [saved(OURS, url('other')), saved(SIDECAR, url('w'))];
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBe(true);
    expect(await isNwcConnectionBackedUp(ME, url('new'))).toBe(false);
  });

  it('a backup that cannot be read might be the one', async () => {
    NSEC();
    const broken = { ...saved(WISP, url('w')), content: 'garbage' };
    const signed = finalizeEvent(broken, bytes(SK));
    h.relays['wss://app.example'] = [signed, saved(SIDECAR, url('other'))];
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBeNull();
  });

  it('shows with no backup, even if one relay is down, but not if none answered', async () => {
    h.own = { status: 'known', write: ['wss://dead.example'] };
    h.relays['wss://dead.example'] = 'refuses';
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBe(false);
    h.relays['wss://app.example'] = 'refuses';
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBeNull();
    h.relays['wss://app.example'] = [];
    h.own = { status: 'unknown' };
    expect(await isNwcConnectionBackedUp(ME, url('w'))).toBeNull();
  });
});
