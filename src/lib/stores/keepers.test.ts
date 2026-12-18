/** Keepers storage: accounts, tabs and Undo. Each "tab" is its own copy of the store over one localStorage. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
const store = new Map<string, string>();
let full = false;
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('QuotaExceededError');
    store.set(k, String(v));
  },
  removeItem: (k: string) => void store.delete(k)
});
const fetchSpy = vi.fn();
vi.stubGlobal('fetch', fetchSpy);

type Store = typeof import('./keepers');
type Tab = { ks: Store; pk: { set: (v: string) => void } };
async function openTab(pubkey: string): Promise<Tab> {
  vi.resetModules();
  const { writable } = await import('svelte/store');
  const userPublickey = writable(pubkey);
  vi.doMock('$lib/nostr', () => ({ ndk: writable({}), userPublickey }));
  return { ks: await import('./keepers'), pk: userPublickey };
}

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const KEY = `zc.keepers.v1:${ALICE}`;
const a = (d: string) => `30023:${'c3'.repeat(32)}:${d}`;
const recipe = (d: string, hash = '1') => ({ a: a(d), hash: hash.repeat(64) });
const addresses = (t: Tab) => get(t.ks.keepers).map((k) => k.a);
function save(t: Tab, pubkey: string, r: ReturnType<typeof recipe>) {
  const result = t.ks.saveKeeper(pubkey, r);
  if (result.status !== 'saved') throw new Error(result.status);
  return result.save;
}

let A: Tab;
let B: Tab;
beforeEach(async () => {
  store.clear();
  full = false;
  A = await openTab(ALICE);
  B = await openTab(ALICE);
});

describe('Keepers store', () => {
  it('stores only the address, hash and day, and makes no request', () => {
    save(A, ALICE, recipe('x'));
    const raw = JSON.parse(store.get(KEY)!);
    expect(Object.keys(raw)).toEqual(['v', 'items']);
    expect(raw.v).toBe(1);
    expect(raw.items).toHaveLength(1);
    expect(raw.items[0]).toEqual({ ...recipe('x'), on: raw.items[0].on });
    expect(raw.items[0].on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...store.keys()]).toEqual([KEY]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('twice, or in two tabs, keeps one entry', () => {
    save(A, ALICE, recipe('x'));
    const raw = store.get(KEY);
    expect(A.ks.saveKeeper(ALICE, recipe('x')).status).toBe('already');
    expect(B.ks.saveKeeper(ALICE, recipe('x')).status).toBe('already');
    expect(store.get(KEY)).toBe(raw);
  });
  it('a stale tab keeps what another tab saved', () => {
    save(A, ALICE, recipe('x'));
    save(B, ALICE, recipe('y'));
    A.ks.refreshKeepers();
    expect(addresses(A)).toEqual([a('x'), a('y')]);
  });
  it('Undo leaves storage as it was', () => {
    A.ks.undoKeeperSave(save(A, ALICE, recipe('x')));
    expect(store.has(KEY)).toBe(false);
    save(A, ALICE, recipe('x'));
    save(A, ALICE, recipe('y'));
    const before = store.get(KEY);
    // The recipe changed: saving again updates the entry; Undo restores it in place.
    const update = save(A, ALICE, recipe('x', '2'));
    expect(addresses(A)).toEqual([a('y'), a('x')]);
    expect(A.ks.undoKeeperSave(update)).toBe(true);
    expect(store.get(KEY)).toBe(before);
  });
  it('Undo does nothing once the entry changed or went away', () => {
    const first = save(A, ALICE, recipe('x'));
    save(B, ALICE, recipe('x', '2'));
    const raw = store.get(KEY);
    expect(A.ks.undoKeeperSave(first)).toBe(false);
    expect(store.get(KEY)).toBe(raw);
    B.ks.removeKeeper(a('x'));
    expect(A.ks.undoKeeperSave(first)).toBe(false);
    expect(store.has(KEY)).toBe(false);
  });
  it('accounts are separate, and a card opened for one can’t save to the other', () => {
    const aliceSave = save(A, ALICE, recipe('x'));
    const raw = store.get(KEY);
    A.pk.set(BOB);
    expect(addresses(A)).toEqual([]);
    expect(A.ks.saveKeeper(ALICE, recipe('y')).status).toBe('failed');
    expect(A.ks.undoKeeperSave(aliceSave)).toBe(false);
    A.ks.removeAllKeepers();
    expect([...store.keys()]).toEqual([KEY]);
    expect(store.get(KEY)).toBe(raw);
    A.pk.set(ALICE);
    expect(addresses(A)).toEqual([a('x')]);
  });
  it('signed out: nothing shown, nothing saved, nothing removed', () => {
    save(A, ALICE, recipe('x'));
    A.pk.set('');
    expect(addresses(A)).toEqual([]);
    expect(A.ks.saveKeeper('', recipe('y')).status).toBe('failed');
    expect(store.size).toBe(1);
  });
  it('a full or blocked storage fails without changing anything', () => {
    save(A, ALICE, recipe('x'));
    const raw = store.get(KEY);
    full = true;
    expect(A.ks.saveKeeper(ALICE, recipe('y')).status).toBe('failed');
    expect(store.get(KEY)).toBe(raw);
    expect(addresses(A)).toEqual([a('x')]);
  });
  it('gated recipes and malformed hashes', () => {
    expect(A.ks.saveKeeper(ALICE, { ...recipe('x'), a: `35000:${ALICE}:x` }).status).toBe('failed');
    expect(A.ks.saveKeeper(ALICE, { ...recipe('x'), hash: '' }).status).toBe('failed');
    expect(store.size).toBe(0);
  });
  it('skips unreadable entries and never overwrites a newer format', () => {
    store.set(KEY, 'not json');
    expect(A.ks.refreshKeepers()).toEqual([]);
    store.set(
      KEY,
      JSON.stringify({ v: 1, items: [null, { a: 'x' }, { ...recipe('x'), on: '2026-12-01' }] })
    );
    expect(A.ks.refreshKeepers()).toHaveLength(1);
    const newer = JSON.stringify({ v: 2, items: [] });
    store.set(KEY, newer);
    expect(A.ks.saveKeeper(ALICE, recipe('y')).status).toBe('failed');
    expect(store.get(KEY)).toBe(newer);
  });
  it('follows other tabs through storage events', () => {
    const handlers: Record<string, (e: { key?: string | null }) => void> = {};
    const stop = A.ks.watchKeepersInOtherTabs({
      addEventListener: (t, f) => void (handlers[t] = f),
      removeEventListener: (t) => void delete handlers[t]
    });
    save(B, ALICE, recipe('x'));
    handlers.storage({ key: 'something.else' });
    expect(addresses(A)).toEqual([]);
    handlers.storage({ key: KEY });
    expect(addresses(A)).toEqual([a('x')]);
    stop();
    expect(handlers).toEqual({});
  });
});
