/** The real auth manager, with a browser extension that arrives when we say. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true, dev: false }));

const ME = 'a'.repeat(64);
const VAULT = JSON.stringify({
  version: 1,
  pubkey: ME,
  nsecCiphertext: 'x',
  createdAt: 1,
  keys: [{ credentialId: 'c', wrappedDek: 'w', dekIv: 'i' }]
});
let saved: Record<string, string>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  saved = { nostrcooking_loggedInPublicKey: ME };
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved[k] ?? null,
    setItem: (k: string, v: string) => void (saved[k] = v),
    removeItem: (k: string) => void delete saved[k]
  });
  vi.stubGlobal('window', globalThis);
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as any).nostr;
});

/** Milliseconds until records may be unlocked, and whether the signer is there then. */
async function waits(arrives: number | null) {
  const appear = () => ((globalThis as any).nostr = { getPublicKey: async () => ME });
  if (arrives === 0) appear();
  else if (arrives !== null) setTimeout(appear, arrives);
  const { createAuthManager } = await import('$lib/authManager');
  const { whenExtensionRestored } = await import('./extensionRestore');
  const { isSignerConnected } = await import('./signerConnected');
  const from = Date.now();
  createAuthManager(new NDK());
  let after = -1;
  void whenExtensionRestored().then(() => (after = Date.now() - from));
  for (let i = 0; i < 80 && after < 0; i++) await vi.advanceTimersByTimeAsync(100);
  return { after, connected: isSignerConnected(ME) };
}

describe('a saved extension sign-in', () => {
  it('there at once: no wait', async () => {
    const { after, connected } = await waits(0);
    expect(connected).toBe(true);
    expect(after).toBeLessThanOrEqual(100);
  });

  for (const ms of [500, 3000]) {
    it(`after ${ms} ms: waits for it`, async () => {
      const { after, connected } = await waits(ms);
      expect(connected).toBe(true);
      expect(after).toBeGreaterThanOrEqual(ms);
      expect(after).toBeLessThan(ms + 600);
    });
  }

  it('never: gives up, and says the signer is not connected', async () => {
    const { after, connected } = await waits(null);
    expect(connected).toBe(false);
    expect(after).toBeGreaterThan(4000);
    expect(after).toBeLessThan(6000);
    // Signed out, but not by choice.
    const { isExtensionMissing } = await import('./extensionRestore');
    expect(isExtensionMissing('')).toBe(true);
    expect(isExtensionMissing(ME)).toBe(false);
  });
});

describe('every other sign-in', () => {
  const cases: [string, Record<string, string>][] = [
    ['a key', { nostrcooking_loggedInPublicKey: ME, nostrcooking_privateKey: 'b'.repeat(64) }],
    ['a remote signer', { nostrcooking_loggedInPublicKey: ME, nostrcooking_authMethod: 'nip46' }],
    ['a locked passkey', { nostrcooking_loggedInPublicKey: ME, nostrcooking_vault_v1: VAULT }],
    ['nobody', {}]
  ];
  for (const [name, storage] of cases) {
    it(`${name}: carries straight on`, async () => {
      saved = storage;
      // No auth manager yet, so anything that waited for one would hang here.
      const { whenExtensionRestored } = await import('./extensionRestore');
      let done = false;
      void whenExtensionRestored().then(() => (done = true));
      await Promise.resolve();
      await Promise.resolve();
      expect(done).toBe(true);
      const { isExtensionMissing } = await import('./extensionRestore');
      expect(isExtensionMissing('')).toBe(false);
    });
  }
});

describe('whenSignInRestored', () => {
  it('an extension that arrives late: waits, and the signer is there', async () => {
    setTimeout(() => ((globalThis as any).nostr = { getPublicKey: async () => ME }), 3000);
    const { createAuthManager } = await import('$lib/authManager');
    const { whenSignInRestored } = await import('./extensionRestore');
    const ndk = new NDK();
    createAuthManager(ndk);
    let signer: unknown;
    let after = -1;
    const from = Date.now();
    void whenSignInRestored().then(() => ([signer, after] = [ndk.signer, Date.now() - from]));
    for (let i = 0; i < 80 && after < 0; i++) await vi.advanceTimersByTimeAsync(100);
    expect(after).toBeGreaterThanOrEqual(3000);
    expect(signer).toBeDefined();
  });

  it('a remote signer: waits for it to reconnect', async () => {
    saved = { nostrcooking_loggedInPublicKey: ME, nostrcooking_authMethod: 'nip46' };
    saved.nostrcooking_nip46 = '{}';
    const { AuthManager, createAuthManager } = await import('$lib/authManager');
    const { whenSignInRestored } = await import('./extensionRestore');
    let connect = () => {};
    vi.spyOn(AuthManager.prototype as any, 'reconnectNIP46').mockReturnValue(
      new Promise<void>((done) => (connect = done))
    );
    createAuthManager(new NDK());
    let done = false;
    void whenSignInRestored().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(5000);
    expect(done).toBe(false);
    connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it('an extension whose question is ignored: signing in with a key ends the wait', async () => {
    (globalThis as any).nostr = { getPublicKey: () => new Promise(() => {}) };
    const { createAuthManager } = await import('$lib/authManager');
    const { whenSignInRestored } = await import('./extensionRestore');
    const manager = createAuthManager(new NDK());
    let done = 0;
    void whenSignInRestored().then(() => done++);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(done).toBe(0);
    // What every way of signing in ends with.
    (manager as any).updateState({ isAuthenticated: true, publicKey: ME });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(1);
    // The old question is still open.
    void whenSignInRestored().then(() => done++);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(2);
  });

  it('nobody signed in: no wait', async () => {
    saved = {};
    const { whenSignInRestored } = await import('./extensionRestore');
    await whenSignInRestored();
  });
});
