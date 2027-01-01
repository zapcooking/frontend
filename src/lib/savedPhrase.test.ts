import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BackupEvent } from '$lib/wallet/walletBackupSearch';

/** Real phrase storage, wallet ids and backup picking. The relays and the signer are faked. */
const h = vi.hoisted(() => ({
  events: [] as BackupEvent[],
  relays: null as null | Promise<never>,
  decrypt: vi.fn()
}));
vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndkReady: Promise.resolve(), userPublickey: writable(''), ndk: writable({}) };
});
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip44',
  canCreateNostrBackup: () => true,
  getNostrBackupBlocker: () => null,
  detectEncryptionMethod: () => 'nip44',
  decryptWithSource: h.decrypt
}));
vi.mock('$lib/wallet/walletBackupSearch', async (original: () => Promise<object>) => ({
  ...(await original()),
  searchWalletBackups: () => {
    const found = h.relays ?? Promise.resolve({ events: h.events, complete: true, answered: true });
    return { soon: () => found, done: found, soFar: () => ({ events: [], complete: false }) };
  }
}));

import { getSparkWalletId } from '$lib/spark';
import { hasSavedPhrase, isPhraseBackedUp, LOOK_MS } from './savedPhrase';

const ME = 'a'.repeat(64);
const MINE = `${'abandon '.repeat(11)}about`;
const OTHER = `${'zoo '.repeat(11)}wrong`;
const disk = new Map<string, string>();
const backup = (phrase: string | null, at = 1, extra: Partial<BackupEvent> = {}): BackupEvent => ({
  pubkey: ME,
  created_at: at,
  content: 'sealed',
  tags: [['d', phrase ? `spark-wallet-backup:${getSparkWalletId(phrase)}` : 'spark-wallet-backup']],
  ...extra
});
/** What the signer makes of the record that is saved here. */
const opensAs = (phrase: string) =>
  h.decrypt.mockResolvedValue({ plaintext: phrase, source: 'session' });

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  disk.clear();
  disk.set(`spark_wallet_${ME}`, JSON.stringify({ version: 2, ciphertext: 'sealed' }));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => void disk.set(key, value),
    removeItem: (key: string) => void disk.delete(key)
  });
  h.events = [];
  h.relays = null;
  h.decrypt.mockReset();
  opensAs(MINE);
});
afterEach(() => void vi.useRealTimers());

it('knows whose phrase is saved here', () => {
  expect(hasSavedPhrase(ME)).toBe(true);
  expect(hasSavedPhrase('b'.repeat(64))).toBe(false);
});

it('a backup of this wallet counts, also when it was typed differently', async () => {
  h.events = [backup(OTHER), backup(MINE)];
  expect(await isPhraseBackedUp(ME)).toBe(true);
  opensAs(` ${MINE.toUpperCase()} `);
  expect(await isPhraseBackedUp(ME)).toBe(true);
});

it('another wallet, one without an id, or a deleted one does not', async () => {
  for (const events of [
    [backup(OTHER)],
    [backup(null)],
    [backup(MINE, 1), backup(MINE, 2, { content: '' })],
    [backup(MINE, 1, { pubkey: 'b'.repeat(64) })]
  ]) {
    h.events = events;
    expect(await isPhraseBackedUp(ME)).toBe(false);
  }
});

it('the "written down" mark and the wallet list are not proof', async () => {
  disk.set(`spark_backup_status_${ME}`, 'manual');
  disk.set('zapcooking_wallets', JSON.stringify([{ kind: 4, data: getSparkWalletId(OTHER) }]));
  h.events = [backup(OTHER)];
  expect(await isPhraseBackedUp(ME)).toBe(false);
});

it('no backup on the relays: the signer is not asked', async () => {
  expect(await isPhraseBackedUp(ME)).toBe(false);
  expect(h.decrypt).not.toHaveBeenCalled();
});

it('an error from the relays or the signer is a no', async () => {
  h.events = [backup(MINE)];
  h.decrypt.mockRejectedValue(new Error('declined'));
  expect(await isPhraseBackedUp(ME)).toBe(false);
  opensAs(MINE);
  h.relays = Promise.reject(new Error('offline'));
  expect(await isPhraseBackedUp(ME)).toBe(false);
});

it('relays or a signer that never answer are a no after a few seconds', async () => {
  vi.useFakeTimers();
  const never = new Promise<never>(() => {});
  for (const hang of [() => (h.relays = never), () => h.decrypt.mockReturnValue(never)]) {
    h.events = [backup(MINE)];
    h.relays = null;
    hang();
    let result: boolean | undefined;
    void isPhraseBackedUp(ME).then((yes) => (result = yes));
    await vi.advanceTimersByTimeAsync(LOOK_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
  }
});
