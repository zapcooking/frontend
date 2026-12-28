/** "Swaps I always make" in the store: saving, forgetting, other tabs, other accounts, the switch. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k)
});

async function openTab(pubkey: string) {
  vi.resetModules();
  const { writable } = await import('svelte/store');
  const pk = writable('');
  vi.doMock('$lib/nostr', () => ({ ndk: writable({}), userPublickey: pk }));
  const ks = await import('./kitchenProfile');
  ks.kitchenProfileFlag.set(true);
  ks.usualSwapsFlag.set(true);
  pk.set(pubkey);
  return { ks, pk };
}
type Tab = Awaited<ReturnType<typeof openTab>>;

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const MILK = { from: 'milk', to: 'oat milk' };
const BUTTER = { from: 'butter', to: 'olive oil' };
const ASK = 'Give me a pancake recipe';
const stored = (pk = ALICE) =>
  JSON.parse(store.get(`zc.kitchenProfile.v1:${pk}`) ?? '{}').profile?.swaps;

let A: Tab;
beforeEach(async () => {
  store.clear();
  A = await openTab(ALICE);
});

describe('saving and forgetting', () => {
  it('saves, edits and forgets one at a time', () => {
    expect(A.ks.saveUsualSwap(MILK)).toBeNull();
    expect(A.ks.saveUsualSwap(BUTTER)).toBeNull();
    expect(get(A.ks.usualSwaps)).toEqual([MILK, BUTTER]);
    expect(get(A.ks.kitchenProfileMeta).swaps?.source).toBe('preferences');
    expect(A.ks.saveUsualSwap({ from: 'milk', to: 'soy milk' }, MILK)).toBeNull();
    expect(A.ks.forgetUsualSwap({ from: 'milk', to: 'soy milk' })).toBe(true);
    expect(stored()).toEqual([BUTTER]);
    expect(A.ks.forgetUsualSwap(BUTTER)).toBe(true);
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
  });

  it('a refused swap changes nothing, and so does storage that cannot be written', () => {
    A.ks.saveUsualSwap(MILK);
    expect(A.ks.saveUsualSwap({ from: 'milk', to: 'ghee' })).toContain('already have');
    expect(stored()).toEqual([MILK]);
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(A.ks.saveUsualSwap(BUTTER)).toContain("Couldn't save");
    set.mockRestore();
    expect(get(A.ks.usualSwaps)).toEqual([MILK]);
  });

  it('Forget everything removes them, also while the switch is off', () => {
    A.ks.saveUsualSwap(MILK);
    A.ks.usualSwapsFlag.set(false);
    // Keeps Forget everything on the page when swaps are all that's stored.
    expect(get(A.ks.hasStoredSwaps)).toBe(true);
    expect(A.ks.forgetKitchenMemory()).toBe(true);
    expect(get(A.ks.hasStoredSwaps)).toBe(false);
    A.ks.usualSwapsFlag.set(true);
    expect(get(A.ks.usualSwaps)).toEqual([]);
    expect(stored()).toBeUndefined();
  });
});

describe('Cheffy', () => {
  it('gets them only with sharing on, and only for a recipe request', () => {
    A.ks.saveUsualSwap(MILK);
    expect(A.ks.cheffyProfileForRequest(ASK, 'chat')).toBeUndefined();
    A.ks.setCheffyUsesProfile(true);
    expect(A.ks.cheffyProfileForRequest(ASK, 'chat')).toEqual({ swaps: [MILK] });
    A.ks.saveUsualSwap(BUTTER);
    expect(A.ks.cheffyProfileForRequest(`${ASK} with regular milk`, 'chat')).toEqual({
      swaps: [BUTTER]
    });
    expect(A.ks.cheffyProfileForRequest('How do I boil an egg?', 'chat')).toBeUndefined();
  });
});

describe('the switch', () => {
  it('off: nothing sees them, other preferences work, and saving one keeps them', () => {
    A.ks.saveUsualSwap(MILK);
    A.ks.setCheffyUsesProfile(true);
    A.ks.usualSwapsFlag.set(false);
    expect(get(A.ks.savedKitchenProfile)).toEqual({});
    expect(get(A.ks.usualSwaps)).toEqual([]);
    expect(A.ks.cheffyProfileForRequest(ASK, 'chat')).toBeUndefined();
    A.ks.saveKitchenProfileField('householdServings', 4);
    expect(A.ks.cheffyProfileForRequest(ASK, 'chat')).toEqual({ householdServings: 4 });
    expect(stored()).toEqual([MILK]);
  });

  it('needs the cooking preferences flag too', () => {
    A.ks.saveUsualSwap(MILK);
    A.ks.kitchenProfileFlag.set(false);
    expect(get(A.ks.usualSwaps)).toEqual([]);
  });
});

describe('other tabs and accounts', () => {
  it('tabs keep each other’s swaps, and a forgotten one stays gone without a storage event', async () => {
    const B = await openTab(ALICE);
    A.ks.saveUsualSwap(MILK);
    B.ks.saveUsualSwap(BUTTER);
    expect(stored()).toEqual([MILK, BUTTER]);
    B.ks.setCheffyUsesProfile(true);
    A.ks.forgetUsualSwap(MILK);
    expect(B.ks.cheffyProfileForRequest(ASK, 'chat')).toEqual({ swaps: [BUTTER] });
    expect(B.ks.saveUsualSwap({ from: 'milk', to: 'soy milk' }, MILK)).toContain('forgotten');
    expect(stored()).toEqual([BUTTER]);
  });

  it('never shows another cook’s, and none when signed out', () => {
    A.ks.saveUsualSwap(MILK);
    A.pk.set(BOB);
    expect(get(A.ks.usualSwaps)).toEqual([]);
    A.ks.saveUsualSwap(BUTTER);
    expect(stored()).toEqual([MILK]);
    A.pk.set('');
    expect(get(A.ks.usualSwaps)).toEqual([]);
    expect(A.ks.saveUsualSwap(MILK)).toContain("Couldn't save");
    A.pk.set(ALICE);
    expect(get(A.ks.usualSwaps)).toEqual([MILK]);
  });
});
