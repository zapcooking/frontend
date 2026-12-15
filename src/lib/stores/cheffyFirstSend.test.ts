/**
 * Issue #1066: a message sent while the stored session is still being
 * restored (the composer renders signed in from localStorage before the
 * signer is attached) must either send once the session settles or stay
 * visible with Try again. It must never change another account's memory.
 *
 * Synthetic accounts, synthetic localStorage, mocked signer and mocked AI;
 * the session check is controlled by the test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

type Check = 'ready' | 'other-account' | 'signed-out';
// One pending restore shared by every caller (the send and automatic memory).
let resolveCurrent: (c: Check) => void = () => {};
let current: Promise<Check>;
function rearm() {
  current = new Promise<Check>((resolve) => {
    resolveCurrent = resolve;
  });
}
const settle = (c: Check) => resolveCurrent(c);
const sessionReadyFor = vi.fn(() => current);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/auth/sessionReady', () => ({ sessionReadyFor: (pk: string) => sessionReadyFor(pk) }));
const sign = vi.fn(async () => 'Nostr synthetic');
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: () => sign() }));
vi.mock('$lib/photoAsk', () => ({
  askAboutPhoto: vi.fn(),
  fileToBase64: vi.fn(),
  isPhotoAskRetryable: () => true
}));
vi.mock('$lib/cheffyTrialClient', () => ({
  loadCheffyTrial: vi.fn(async () => ({ remaining: 3, limit: 3 }))
}));

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  }
});
vi.stubGlobal('window', { location: { origin: 'https://zap.cooking' } });
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const { userPublickey } = await import('$lib/nostr');
const ks = await import('./kitchenProfile');
const chat = await import('./cheffyChat');

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const flush = () => new Promise((r) => setTimeout(r, 0));
const kinds = () => get(chat.cheffyThread).map((m) => `${m.role}:${m.kind}`);

beforeEach(() => {
  store.clear();
  ks.kitchenProfileFlag.set(true);
  ks.cheffyAutoMemoryFlag.set(true);
  rearm();
  userPublickey.set('');
  chat.cheffyThread.set([]);
  chat.cheffyLoading.set(false);
  chat.cheffyExperienceMode.set(false);
  chat.cheffyMemoryChange.set(null);
  sessionReadyFor.mockClear();
  sign.mockClear();
  fetchMock.mockReset().mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, output: 'Synthetic Cheffy reply' })
  }));
});

describe('first message while the session restores (#1066)', () => {
  it('stays visible while waiting, then sends once the session is this account', async () => {
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('What can I make with eggs?');
    await flush();
    // Visible: the cook's message and Cheffy's pending bubble. Nothing signed yet.
    expect(kinds()).toEqual(['user:text', 'cheffy:pending']);
    expect(sign).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    settle('ready');
    await sending;
    expect(sign).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kinds()).toEqual(['user:text', 'cheffy:text']);
  });

  it('settles signed out: the message stays with Try again, nothing is sent', async () => {
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('What can I make with eggs?');
    await flush();
    settle('signed-out');
    await sending;
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = get(chat.cheffyThread);
    expect(thread[0]).toMatchObject({ role: 'user', content: 'What can I make with eggs?' });
    expect(thread[1]).toMatchObject({ kind: 'error', content: 'Sign in to send this message.' });
    expect(thread[1].retryable).not.toBe(false);
  });

  it('Try again sends it once the cook is signed in', async () => {
    userPublickey.set(ALICE);
    const first = chat.sendCheffy('What can I make with eggs?');
    await flush();
    settle('signed-out');
    await first;
    rearm(); // the cook signs in; a fresh check
    const retry = chat.retryCheffy();
    await flush();
    settle('ready');
    await retry;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kinds()).toEqual(['user:text', 'cheffy:text']);
  });

  it('a message sent before the session settles saves no memory until it is confirmed', async () => {
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('I usually cook for four');
    await flush();
    expect(get(ks.savedKitchenProfile)).toEqual({});
    settle('ready');
    await sending;
    await flush();
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(get(chat.cheffyMemoryChange)?.pubkey).toBe(ALICE);
  });

  it('restore settles on another account: neither account’s memory changes', async () => {
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('I usually cook for four');
    await flush();
    settle('other-account');
    await sending;
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect([...store.keys()].filter((k) => k.startsWith('zc.kitchenProfile.v1:'))).toEqual([]);
  });

  it('the account switches while waiting: the message is discarded and memory is untouched', async () => {
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('I usually cook for four');
    await flush();
    userPublickey.set(BOB); // clears the messenger thread
    settle('ready'); // the check was for Alice; she is no longer active
    await sending;
    await flush();
    expect(get(chat.cheffyThread)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
    expect(store.has(`zc.kitchenProfile.v1:${BOB}`)).toBe(false);
  });

  it('restore fails and signs out: the message is held, then put back for the same account only', async () => {
    const { hasHeldCheffyMessage } = await import('$lib/cheffyHeldMessage');
    userPublickey.set(ALICE);
    const sending = chat.sendCheffy('I usually cook for four');
    await flush();
    userPublickey.set(''); // the layout clears the pubkey on a failed restore
    settle('signed-out');
    await sending;
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(get(hasHeldCheffyMessage)).toBe(true);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    userPublickey.set(ALICE);
    expect(get(chat.cheffyDraft)).toBe('I usually cook for four');
    expect(get(hasHeldCheffyMessage)).toBe(false);
    // Not saved as memory until the cook sends it.
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
  });

  it('a held message is never handed to a different account', async () => {
    const { hasHeldCheffyMessage } = await import('$lib/cheffyHeldMessage');
    userPublickey.set(ALICE);
    chat.cheffyDraft.set('');
    const sending = chat.sendCheffy('I usually cook for four');
    await flush();
    userPublickey.set('');
    settle('signed-out');
    await sending;
    userPublickey.set(BOB);
    expect(get(chat.cheffyDraft)).toBe('');
    expect(get(hasHeldCheffyMessage)).toBe(false);
    userPublickey.set(ALICE);
    expect(get(chat.cheffyDraft)).toBe('');
  });
  it('a message held by the /cheffy page is not taken by the messenger, open or closed', async () => {
    const { hasHeldCheffyMessage, holdUnsentCheffyMessage, takeHeldCheffyMessage } = await import(
      '$lib/cheffyHeldMessage'
    );
    chat.cheffyDraft.set('');
    userPublickey.set('');
    // The page's restore failed and signed the cook out before its message was sent.
    holdUnsentCheffyMessage(ALICE, 'I usually cook for six', 'page');
    // Same account signs in: the messenger store hears it first.
    userPublickey.set(ALICE);
    expect(get(chat.cheffyDraft)).toBe('');
    expect(get(hasHeldCheffyMessage)).toBe(true);
    // The page's composer gets it back, once.
    expect(takeHeldCheffyMessage(ALICE, 'page')).toBe('I usually cook for six');
    expect(get(hasHeldCheffyMessage)).toBe(false);
    expect(takeHeldCheffyMessage(ALICE, 'page')).toBeNull();
  });

  it('a message held by the /cheffy page is still dropped when another account signs in', async () => {
    const { hasHeldCheffyMessage, holdUnsentCheffyMessage, takeHeldCheffyMessage } = await import(
      '$lib/cheffyHeldMessage'
    );
    userPublickey.set('');
    holdUnsentCheffyMessage(ALICE, 'I usually cook for six', 'page');
    userPublickey.set(BOB);
    expect(get(chat.cheffyDraft)).toBe('');
    expect(get(hasHeldCheffyMessage)).toBe(false);
    userPublickey.set(ALICE);
    expect(takeHeldCheffyMessage(ALICE, 'page')).toBeNull();
  });
});
