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
  /** A list of events, given at once or after `ms`, or how it fails. `unopened` never connects. */
  relays: {} as Record<string, unknown[] | { ms: number; has: unknown[] } | 'silent' | 'refuses' | 'unopened'>,
  closed: [] as string[],
  own: { status: 'known', write: [] } as { status: string; write?: string[]; withoutPurplepages?: true },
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

import { clearDecryptCache, decrypt } from '$lib/encryptionService';
import { forgetBackupSearch, savedBackups } from './walletBackupSearch';
const publish = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./walletBackupPublish', () => ({ saveBackup: publish }));

import {
  hasNwcBackupInNostr,
  isNwcConnectionBackedUp,
  isOurNwcBackupOf,
  restoreNwcFromAnyApp,
  restoreNwcFromNostr,
  type RestoredNwc
} from './nwcBackup';
import { findSparkBackups, hasSparkBackupInNostr } from '$lib/spark';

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
      if (h.relays[this.name] === 'unopened') return;
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text: string) {
    const [type, id, ...filters] = JSON.parse(text);
    if (type !== 'REQ') return;
    h.asked.push(this.name);
    const say = (...m: unknown[]) => this.onmessage?.({ data: JSON.stringify(m) });
    const has = h.relays[this.name] ?? [];
    if (has === 'silent') return;
    if (has === 'refuses') return say('CLOSED', id, 'auth-required: sign in first');
    const answer = (events: unknown[]) => {
      const wanted = (e: Ev) =>
        filters.some((f: { '#d'?: string[] }) => !f['#d'] || f['#d'].includes(e.tags[0][1]));
      for (const e of events as Ev[]) if (wanted(e)) say('EVENT', id, e);
      say('EOSE', id);
    };
    if (Array.isArray(has)) answer(has);
    else setTimeout(() => answer(has.has), has.ms);
  }
  close() {
    h.closed.push(this.name);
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
  forgetBackupSearch(ME);
  h.closed.length = 0;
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
    h.relays['wss://app.example'] = [saved(SIDECAR, url('theirs'), 9)];
    expect(await restoreNwcFromNostr(ME)).toBeNull();
    expect(extension).not.toHaveBeenCalled();
    forgetBackupSearch(ME);
    h.relays['wss://app.example'] = [saved(SIDECAR, url('theirs'), 9), saved(OURS, url('ours'), 1)];
    expect(await restoreNwcFromNostr(ME)).toBe(url('ours'));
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
    // The search goes on, and Restore joins it: nobody is asked twice.
    const joined = restore();
    await vi.advanceTimersByTimeAsync(10);
    const restored = await joined;
    expect(restored).toMatchObject({ app: 'Sidecar', complete: false });
    await asked(1);
    await vi.advanceTimersByTimeAsync(6100);
    expect(await restored?.later).toBe('unsure');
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
    publish.mockClear();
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
    await restored?.saveAgain?.(() => false); // the wallet was removed again
    expect(publish).not.toHaveBeenCalled();
    await restored?.saveAgain?.();
    expect(publish).toHaveBeenCalledTimes(1);
    // The restore at sign-in has nobody to ask, and saves it at once.
    expect(await restoreNwcFromNostr(ME)).toBe(url('gone'));
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("an unreadable relay list isn't proof either", async () => {
    h.own = { status: 'unknown' };
    expect(await hasNwcBackupInNostr(ME)).toBeNull();
    // "None", but not from the relay that would know.
    h.own = { status: 'known', write: [], withoutPurplepages: true };
    expect(await hasNwcBackupInNostr(ME)).toBeNull();
    h.own = { status: 'known', write: [] };
    expect(await hasNwcBackupInNostr(ME)).toBe(false);
    expect(extension).not.toHaveBeenCalled();
  });
});

describe('slow relays', () => {
  const slow = (ms: number, ...has: Ev[]) => {
    h.own = { status: 'known', write: ['wss://slow.example'] };
    h.relays['wss://slow.example'] = { ms, has };
  };
  /** Lets `ms` pass, and says how a promise stands. */
  const after = async <T>(ms: number, p: Promise<T>) => {
    let value: T | 'waiting' = 'waiting';
    void p.then((v) => (value = v));
    await vi.advanceTimersByTimeAsync(ms);
    return value as T | 'waiting';
  };
  beforeEach(() => void vi.useFakeTimers());

  it('one that answers in time settles it without a question', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    slow(500);
    const restored = restore();
    expect(await after(600, restored)).toMatchObject({ connection: url('w'), complete: true });
  });

  it('a backup is offered a second after it is found, and confirmed once they answer', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    slow(3000);
    const restored = (await after(1200, restore())) as RestoredNwc;
    expect(restored).toMatchObject({ connection: url('w'), complete: false });
    expect(await after(1000, restored.later!)).toBe('waiting');
    expect(await after(1000, restored.later!)).toBe('there');
  });

  it('a deletion that comes later is told, and the backup is not saved again', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('gone'), 1)];
    slow(3000, saved(SIDECAR, '', 2));
    const restored = (await after(1200, restore())) as RestoredNwc;
    expect(restored.complete).toBe(false);
    expect(await after(2000, restored.later!)).toBe('deleted');
  });

  it('a newer copy that comes later is not called a deletion, and is the one restored', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('old'), 1)];
    slow(3000, saved(SIDECAR, url('new'), 2));
    const restored = (await after(1200, restore())) as RestoredNwc;
    expect(restored).toMatchObject({ connection: url('old'), complete: false });
    expect(await after(2000, restored.later!)).toBe('replaced');
    const newest = await after(0, restored.newest!());
    expect(newest).toMatchObject({ connection: url('new'), complete: true });
    expect((newest as RestoredNwc).later).toBeUndefined();
  });

  it('a deletion that comes while the signer is asked ends it', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('gone'), 1)];
    slow(2000, saved(SIDECAR, '', 2));
    extension.mockImplementation(
      (_: string, ct: string) =>
        new Promise((r) => setTimeout(() => r(nip44.v2.decrypt(ct, key)), 3000))
    );
    expect(await after(5000, restore())).toBeNull();
  });

  it('the restore at sign-in hears of a deletion within two seconds', async () => {
    h.relays['wss://app.example'] = [saved(OURS, url('gone'), 1)];
    slow(1500, saved(OURS, '', 2));
    expect(await after(2100, restoreNwcFromNostr(ME))).toBeNull();
  });

  it('a socket that never opens is closed, so the next try is not behind it', async () => {
    h.relays['wss://app.example'] = 'unopened';
    const tried = expect(restore()).rejects.toThrow("some relays didn't answer");
    await vi.advanceTimersByTimeAsync(6100);
    await tried;
    expect(h.closed).toContain('wss://app.example');
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    expect(await after(100, restore())).toMatchObject({ connection: url('w'), complete: true });
  });

  it('the check, Restore and the warning ask each relay once between them', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    slow(2500);
    const check = hasNwcBackupInNostr(ME);
    expect(await after(1100, check)).toBe(true);
    const restored = (await after(100, restore())) as RestoredNwc;
    expect(await after(1500, restored.later!)).toBe('there');
    await isNwcConnectionBackedUp(ME, url('w'));
    expect(h.asked.sort()).toEqual(['wss://app.example', 'wss://slow.example']);
  });

  it('the time to approve starts when the signer is asked, not while others are ahead', async () => {
    h.relays['wss://app.example'] = [saved(SIDECAR, url('w'))];
    const answer = (_: string, ct: string) =>
      new Promise<string>((r) => setTimeout(() => r(nip44.v2.decrypt(ct, key)), 12_000));
    extension.mockImplementation(answer);
    void decrypt(ME, nip44.v2.encrypt('another', key), 'nip44');
    expect(await after(25_000, restore())).toMatchObject({ connection: url('w') });
  });
});

describe('Spark backups', () => {
  const PHRASE = 'spark-wallet-backup:0123456789abcdef';
  const listed = async () => (await findSparkBackups(ME)).backups.map((b) => b.walletId);

  it('finds each wallet, among the other app data', async () => {
    const other = 'spark-wallet-backup:fedcba9876543210';
    h.relays['wss://app.example'] = [
      saved('drafts', 'x', 9),
      saved(PHRASE, 'words', 1),
      saved(other, 'words', 2)
    ];
    expect(await listed()).toEqual(['fedcba9876543210', '0123456789abcdef']);
  });

  it('a deleted one stays deleted, whatever an older relay kept', async () => {
    h.own = { status: 'known', write: ['wss://mine.example'] };
    h.relays['wss://app.example'] = [saved(PHRASE, 'words', 1)];
    h.relays['wss://mine.example'] = [saved(PHRASE, '', 2, [['deleted', 'true']])];
    expect(await listed()).toEqual([]);
    expect(await hasSparkBackupInNostr(ME)).toBe(false);
  });

  it('other app data that comes first does not cut the search short', async () => {
    vi.useFakeTimers();
    h.own = { status: 'known', write: ['wss://slow.example'] };
    h.relays['wss://app.example'] = [saved('drafts', 'x', 9)];
    h.relays['wss://slow.example'] = { ms: 1500, has: [saved(PHRASE, 'words', 1)] };
    const found = listed();
    await vi.advanceTimersByTimeAsync(1600);
    expect(await found).toEqual(['0123456789abcdef']);
  });

  it('"none" is said as soon as every relay has, and only then', async () => {
    expect(await findSparkBackups(ME)).toEqual({ backups: [], complete: true });
    expect(await hasSparkBackupInNostr(ME)).toBe(false);
    h.relays['wss://app.example'] = 'refuses';
    expect(await findSparkBackups(ME)).toEqual({ backups: [], complete: false });
    expect(await hasSparkBackupInNostr(ME)).toBeNull();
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

describe('when our own backups were made', () => {
  const SPARK = 'spark-wallet-backup';
  it('by wallet, without those of other apps or the deleted ones, and without the signer', async () => {
    h.relays['wss://app.example'] = [
      saved(SIDECAR, url('theirs'), 9),
      saved(OURS, url('ours'), 5),
      saved(`${SPARK}:one`, 'x', 6),
      saved(`${SPARK}:two`, '', 7),
      saved(SPARK, 'x', 3)
    ];
    expect(await savedBackups(ME)).toEqual({ complete: true, answered: true, nwc: 5, spark: { one: 6 }, olderSpark: 3 });
    expect(extension).not.toHaveBeenCalled();
  });

  it("a relay that didn't answer may have one", async () => {
    h.own = { status: 'known', write: ['wss://dead.example'] };
    h.relays['wss://dead.example'] = 'refuses';
    expect(await savedBackups(ME)).toEqual({ complete: false, answered: true, spark: {} });
  });
});

it("whose our backup is: known once it was opened here, until it's replaced, without asking the signer", async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => kept.set(k, v),
    removeItem() {}
  });
  h.relays['wss://app.example'] = [saved(OURS, url('mine'), 5), saved(SIDECAR, url('theirs'), 9)];
  expect(await isOurNwcBackupOf(ME, url('mine'))).toBeNull();
  expect(extension).not.toHaveBeenCalled();
  await restore();
  extension.mockClear();
  expect(await isOurNwcBackupOf(ME, url('mine'))).toBe(true);
  expect(await isOurNwcBackupOf(ME, url('theirs'))).toBe(false);
  expect([...kept.values()].join()).not.toContain('secret');
  forgetBackupSearch(ME);
  h.relays['wss://app.example'] = [saved(OURS, url('newer'), 6)];
  expect(await isOurNwcBackupOf(ME, url('mine'))).toBeNull();
  expect(extension).not.toHaveBeenCalled();
});
