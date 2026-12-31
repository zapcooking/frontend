/** Syncing with the real auth manager, and a browser extension that never answered once. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const sk = generateSecretKey();
const ME = getPublicKey(sk);
const key = nip44.v2.utils.getConversationKey(sk, ME);

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable(''), ndkReady: Promise.resolve() };
});
vi.mock('$lib/sessionCleanup', () => ({
  clearAccountData: async () => {},
  clearAccountDataForUserChange: async () => {}
}));
vi.mock('./ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  detectEncryptionMethod: () => 'nip44'
}));

import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { createAuthManager } from '$lib/authManager';
import { readLocalItems } from '$lib/cookingSync/local';
import {
  COOKING_SYNC_D_TAG,
  COOKING_SYNC_KIND,
  emptyRecord,
  serializeRecord
} from '$lib/cookingSync/record';
import { decrypt } from '$lib/encryptionService';
import { ndk, userPublickey } from '$lib/nostr';
import { startTurnOn, type CookingItems } from './cookingSyncService';
import { readOwnRecords } from './ownRecords';

const saved = new Map<string, string>();
const storage = {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
  removeItem: (k: string) => void saved.delete(k)
};

beforeEach(() => {
  saved.clear();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('fetch', async () => Response.json({ now: Math.floor(Date.now() / 1000) }));
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as any).nostr;
});

it('its question was ignored, then signed out and in with it again, without a reload', async () => {
  storage.setItem('nostrcooking_loggedInPublicKey', ME);
  const ignored = vi.fn(() => new Promise<string>(() => {}));
  (globalThis as any).nostr = { getPublicKey: ignored };
  const app = new NDK();
  const manager = createAuthManager(app);
  await vi.waitFor(() => expect(ignored).toHaveBeenCalled());
  await manager.logout();
  (globalThis as any).nostr = { getPublicKey: async () => ME, signEvent: async () => ({}) };
  await manager.authenticateWithNIP07();
  (ndk as any).set(app);
  (userPublickey as any).set(ME);

  const content = nip44.v2.encrypt(serializeRecord(emptyRecord()), key);
  const created_at = Math.floor(Date.now() / 1000) - 60;
  const tags = [['d', COOKING_SYNC_D_TAG]];
  const record = finalizeEvent({ kind: COOKING_SYNC_KIND, created_at, tags, content }, sk);
  vi.mocked(readOwnRecords).mockResolvedValue({
    events: [new NDKEvent(undefined, record)],
    complete: true,
    enough: true,
    silent: [],
    deletedAt: new Map()
  });
  vi.mocked(decrypt).mockImplementation(async (_: string, text: string) =>
    nip44.v2.decrypt(text, key)
  );
  const items = {
    storage: () => storage,
    read: (pk: string) => ({ ...readLocalItems(storage, pk)!, autoMemory: 'on' as const })
  } as CookingItems;
  expect((await startTurnOn(items, ME)).status).toBe('ready');
}, 3000);
