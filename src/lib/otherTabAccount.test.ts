import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

// Two tabs share one browser and one extension. This is the tab left behind.

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

const h = vi.hoisted(() => ({
  ndk: { signer: null as unknown },
  nip44: vi.fn(async (..._: string[]) => 'nip44-ct'),
  nip04: vi.fn(async (..._: string[]) => 'nip04-ct'),
  decrypt: vi.fn(async (..._: string[]) => 'plain'),
  sign: vi.fn(async (_: unknown) => 'sig')
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => ({
  ndk: (await import('svelte/store')).writable(h.ndk),
  ndkReady: Promise.resolve()
}));
vi.mock('$lib/groupCacheStorage', () => ({ groupCache: { clearAll: async () => {} } }));
vi.mock('$lib/publishQueue', () => ({ publishQueue: { clearQueue: async () => {}, clearOthers: async () => 0 } }));
vi.mock('$lib/offlineStorage', () => ({ offlineStorage: { clearAll: async () => {} } }));
vi.mock('@nostr-dev-kit/ndk', async () => ({
  ...((await vi.importActual('@nostr-dev-kit/ndk')) as object),
  NDKNip07Signer: class {
    user = async () => ({ pubkey: A, hexpubkey: A });
    sign = (event: unknown) => h.sign(event);
  }
}));

let otherTab: (key: string | null, newValue: string | null) => void;
let auth: import('./authManager').AuthManager;
let enc: typeof import('./encryptionService');
let tab: typeof import('./otherTabAccount');
const sign = () => (h.ndk.signer as { sign(e: unknown): Promise<string> }).sign({});

/** What every signing extension has; NDK's signer, which would call these, is a stand-in here. */
const signs = { getPublicKey: vi.fn(), signEvent: vi.fn() };
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    }
  });
  const listeners: ((e: unknown) => void)[] = [];
  vi.stubGlobal('window', {
    nostr: { ...signs, nip44: { encrypt: h.nip44, decrypt: h.decrypt }, nip04: { encrypt: h.nip04 } },
    addEventListener: (type: string, f: (e: unknown) => void) => type === 'storage' && listeners.push(f)
  });
  otherTab = (key, newValue) => listeners.forEach((f) => f({ key, newValue }));

  const { createAuthManager } = await import('./authManager');
  auth = createAuthManager(h.ndk as never);
  await auth.authenticateWithNIP07();
  enc = await import('./encryptionService');
  tab = await import('./otherTabAccount');
});

const KEY = 'nostrcooking_loggedInPublicKey';

describe('another tab signs in to a different account', () => {
  it('works as usual until then', async () => {
    expect(enc.hasEncryptionSupport()).toBe(true);
    await enc.encrypt(A, 'x');
    expect(await sign()).toBe('sig');
    expect(get(tab.otherTabAccount)).toBe('');
  });

  it('asks the signer for nothing more', async () => {
    otherTab(KEY, B);
    expect(get(tab.otherTabAccount)).toBe(B);
    expect(enc.hasEncryptionSupport()).toBe(false);
    await expect(enc.encrypt(A, 'x')).rejects.toThrow('different tab');
    await expect(enc.decryptWithSource(A, 'ct', 'nip44')).rejects.toThrow('different tab');
    await expect(sign()).rejects.toThrow('different tab');
    expect(h.nip44).not.toHaveBeenCalled();
    expect(h.decrypt).not.toHaveBeenCalled();
    expect(h.sign).not.toHaveBeenCalled();
  });

  it('carries on if that tab comes back to this account, or this one signs in again', async () => {
    otherTab(KEY, B);
    otherTab(KEY, A);
    expect(await sign()).toBe('sig');
    otherTab(KEY, B);
    await auth.authenticateWithNIP07();
    expect(get(tab.otherTabAccount)).toBe('');
    expect(await sign()).toBe('sig');
  });

  it('is noticed after a slow restore, when the other tab was first', () => {
    localStorage.setItem(KEY, B);
    tab.checkStoredAccount();
    expect(get(tab.otherTabAccount)).toBe(B);
  });

  it('ignores signing out, the same account, and other keys', () => {
    otherTab(KEY, null);
    otherTab(KEY, A);
    otherTab('theme', B);
    expect(get(tab.otherTabAccount)).toBe('');
  });
});

describe('a declined request to encrypt', () => {
  for (const message of [
    'You rejected this request',
    'The request timed out waiting for approval in Sidecar'
  ]) {
    it(`is not asked again in the older format: ${message}`, async () => {
      h.nip44.mockRejectedValueOnce(new Error(message));
      await expect(enc.encrypt(A, 'x')).rejects.toThrow(message);
      expect(h.nip04).not.toHaveBeenCalled();
    });
  }

  it('is passed on as one when only the older format is there', async () => {
    (window as unknown as { nostr: object }).nostr = { ...signs, nip04: { encrypt: h.nip04 } };
    h.nip04.mockRejectedValueOnce(new Error('You rejected this request'));
    await expect(enc.encrypt(A, 'x')).rejects.toThrow('You rejected');
  });

  it('still falls back when the extension just cannot do it', async () => {
    h.nip44.mockRejectedValueOnce(new Error('not implemented'));
    expect((await enc.encrypt(A, 'x')).method).toBe('nip04');
  });
});

describe('backing up a wallet connection', () => {
  const url = 'nostr+walletconnect://example?secret=s';

  it("never encrypts one account's wallet while another is signed in", async () => {
    const { backupNwcToNostr } = await import('./wallet/nwcBackup');
    await expect(backupNwcToNostr(B, url)).rejects.toThrow('account changed');
    expect(h.nip44).not.toHaveBeenCalled();
  });

  it('stops before signing if the account changes while the signer encrypts', async () => {
    const { backupNwcToNostr } = await import('./wallet/nwcBackup');
    h.nip44.mockImplementationOnce(async () => {
      tab.noteTabAccount(B);
      return 'ct';
    });
    await expect(backupNwcToNostr(A, url)).rejects.toThrow('account changed');
    expect(h.sign).not.toHaveBeenCalled();
  });
});
