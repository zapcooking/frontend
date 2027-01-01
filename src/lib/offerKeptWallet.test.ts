import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

/** Accounts taking turns on one browser, with the real clean-up and wallet list. */
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), ndkReady: Promise.resolve(), userPublickey: writable('') };
});
const signer = vi.hoisted(() => ({ ready: false, answer: () => {} }));
vi.mock('$lib/encryptionService', () => ({
  canCreateNostrBackup: () => signer.ready,
  encrypt: (_to: string, text: string) =>
    new Promise((resolve) => {
      signer.answer = () => resolve({ ciphertext: `sealed ${text.length}`, method: 'nip44' });
    }),
  getNostrBackupBlocker: () => null
}));
vi.mock('$lib/keptChanges', () => ({ deleteKept: async () => {} }));
vi.mock('$lib/groupCacheStorage', () => ({ groupCache: { clearAll: async () => {} } }));
vi.mock('$lib/publishQueue', () => ({
  publishQueue: { clearQueue: async () => {}, clearOthers: async () => 0 }
}));
vi.mock('$lib/offlineStorage', () => ({ offlineStorage: { clearAll: async () => {} } }));

const ANNA = 'a'.repeat(64);
const BEN = 'b'.repeat(64);
const phrase = (pubkey: string) => `spark_wallet_${pubkey}`;
let disk: Map<string, string>;
let account: Writable<string>;
let cleanup: typeof import('$lib/sessionCleanup');
let list: typeof import('$lib/wallet/walletStore');
let offer: typeof import('./offerKeptWallet').offerKeptWallet;

const settle = () => new Promise((r) => setTimeout(r, 5));
/** What signing in runs, in that order. */
async function signIn(pubkey: string) {
  cleanup.clearAccountDataForUserChange(pubkey);
  account.set(pubkey);
  offer(pubkey);
  await settle();
}
async function addSpark(pubkey: string, id: string) {
  disk.set(phrase(pubkey), `sealed ${id}`);
  list.addWallet(4, 'Breez Spark', id);
  await settle();
}
const ids = () => get(list.wallets).map((w) => w.data);

/** The page loads, with what's saved. */
async function load() {
  account?.set('');
  vi.resetModules();
  account = (await import('$lib/nostr')).userPublickey;
  cleanup = await import('$lib/sessionCleanup');
  list = await import('$lib/wallet/walletStore');
  offer = (await import('./offerKeptWallet')).offerKeptWallet;
  await settle();
}

afterEach(() => account.set(''));
beforeEach(async () => {
  signer.ready = false;
  disk = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => disk.get(k) ?? null,
    setItem: (k: string, v: string) => void disk.set(k, String(v)),
    removeItem: (k: string) => void disk.delete(k),
    key: (i: number) => [...disk.keys()][i] ?? null,
    get length() {
      return disk.size;
    }
  });
  await load();
  await signIn(ANNA);
});

it('Anna, then Ben, then Anna: her wallet is back, and Ben never saw it', async () => {
  await addSpark(ANNA, 'anna-1');
  disk.set(`spark_wallet_legacy_${ANNA}`, 'older copy');
  await signIn(BEN);
  expect(ids()).toEqual([]);
  expect(disk.get('zapcooking_wallets')).not.toContain('anna-1');
  expect(disk.get(phrase(ANNA))).toBe('sealed anna-1');
  expect(disk.get(`spark_wallet_legacy_${ANNA}`)).toBe('older copy');
  offer(BEN, { restored: true });
  expect(ids()).toEqual([]);

  await signIn(ANNA);
  expect(ids()).toEqual(['anna-1']);
  expect(get(list.activeWallet)?.data).toBe('anna-1');
  expect(disk.get('zapcooking_wallets')).toContain('anna-1');
});

it('each gets their own back, and signing out deletes only their own', async () => {
  await addSpark(ANNA, 'anna-1');
  await signIn(BEN);
  await addSpark(BEN, 'ben-1');
  await signIn(ANNA);
  expect(ids()).toEqual(['anna-1']);
  await signIn(BEN);
  expect(ids()).toEqual(['ben-1']);

  await cleanup.clearAccountData(BEN);
  expect(disk.has(phrase(BEN))).toBe(false);
  await signIn(ANNA);
  expect(ids()).toEqual(['anna-1']);
  await signIn(BEN);
  expect(ids()).toEqual([]);
});

it('a wallet she had removed does not come back', async () => {
  await addSpark(ANNA, 'anna-1');
  await signIn(BEN);
  await signIn(ANNA);
  list.removeWallet(get(list.wallets)[0].id);
  await settle();
  await signIn(BEN);
  await signIn(ANNA);
  offer(ANNA, { restored: true });
  expect(ids()).toEqual([]);
  expect(disk.has(phrase(ANNA))).toBe(true);
});

it('another wallet was in use: waits until that one is restored, and stays second', async () => {
  await addSpark(ANNA, 'anna-1');
  const nwc = list.addWallet(3, 'NWC', 'connection');
  list.setActiveWallet(nwc.id);
  await settle();
  await signIn(BEN);
  await signIn(ANNA);
  expect(ids()).toEqual([]);
  // A restore needs an empty list, so a reload before it ends must not lose this either.
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
  list.addWallet(3, 'NWC', 'connection');
  offer(ANNA, { restored: true });
  expect(ids()).toEqual(['connection', 'anna-1']);
  expect(get(list.activeWallet)?.data).toBe('connection');
});

it('someone else signed in before the restore ended: nothing is added to their list', async () => {
  await addSpark(ANNA, 'anna-1');
  await signIn(BEN);
  offer(ANNA, { restored: true });
  expect(ids()).toEqual([]);
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
});

it('the newest wallet counts, and a phrase that is gone is not offered', async () => {
  await addSpark(ANNA, 'anna-1');
  await addSpark(ANNA, 'anna-2');
  await signIn(BEN);
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-2');
  disk.delete(phrase(ANNA));
  await signIn(ANNA);
  offer(ANNA, { restored: true });
  expect(ids()).toEqual([]);
});

it('from before the last account was written down: the stored sign-in says whose it is', async () => {
  await addSpark(ANNA, 'anna-1');
  disk.delete('nostrcooking_lastUserPubkey');
  disk.set('nostrcooking_loggedInPublicKey', ANNA);
  await signIn(BEN);
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
});

it('an old tab signed out meanwhile and emptied the saved list: still offered next time', async () => {
  await addSpark(ANNA, 'anna-1');
  disk.set('zapcooking_wallets', '[]');
  cleanup.keepWallet(ANNA, { name: 'Breez Spark', data: 'anna-1', active: true });
  // This page still lists it.
  offer(ANNA, { restored: true });
  expect(ids()).toEqual(['anna-1']);
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
  await load();
  expect(ids()).toEqual([]);
  await signIn(ANNA);
  expect(ids()).toEqual(['anna-1']);
  offer(ANNA, { restored: true });
  expect(cleanup.getKeptWallet(ANNA)).toBe(null);
});

const CONNECTION = 'nostr+walletconnect://made-up';
/** She comes back, and saving the list waits for her signer to seal the other wallet. */
async function backWithSlowSigner() {
  await addSpark(ANNA, 'anna-1');
  list.setActiveWallet(list.addWallet(3, 'NWC', CONNECTION).id);
  await settle();
  await signIn(BEN);
  signer.ready = true;
  await signIn(ANNA);
  list.addWallet(3, 'NWC', CONNECTION);
  offer(ANNA, { restored: true });
  await settle();
  expect(ids()).toEqual([CONNECTION, 'anna-1']);
  expect(disk.get('zapcooking_wallets')).not.toContain('anna-1');
}
const later = () => new Promise((r) => setTimeout(r, 600));

it('the saved list still waits for the signer: kept until the wallet is in it', async () => {
  await backWithSlowSigner();
  await later();
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
  signer.answer();
  await later();
  expect(disk.get('zapcooking_wallets')).toContain('anna-1');
  expect(cleanup.getKeptWallet(ANNA)).toBe(null);
});

it('removed again while the list waits: does not come back', async () => {
  await backWithSlowSigner();
  list.removeWallet(get(list.wallets)[1].id);
  await later();
  expect(cleanup.getKeptWallet(ANNA)).toBe(null);
});

it('someone else signs in while the list waits: stays kept for her', async () => {
  await backWithSlowSigner();
  await signIn(BEN);
  await later();
  expect(ids()).toEqual([]);
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
});

it('an old tab takes nothing for saved that someone else saved in another', async () => {
  await backWithSlowSigner();
  const tabs = await import('$lib/otherTabAccount');
  tabs.noteTabAccount(ANNA);
  disk.set('nostrcooking_loggedInPublicKey', BEN);
  disk.set('zapcooking_wallets', JSON.stringify([{ id: 9, kind: 4, name: 'S', data: 'ben-1' }]));
  tabs.checkStoredAccount();
  await later();
  expect(cleanup.getKeptWallet(ANNA)?.data).toBe('anna-1');
});
