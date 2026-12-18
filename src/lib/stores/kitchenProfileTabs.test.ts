/**
 * Two tabs of the same origin and account (PR #1072 second review).
 *
 * Each "tab" is its own copy of the store module (vi.resetModules), with
 * its own in-memory stores, sharing one synthetic localStorage, as real
 * tabs do. Most checks run with NO storage event delivered, to prove the
 * guarantees come from reading storage before writes and payloads, not
 * from event timing; the last ones deliver events and check the UI follows.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});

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

type Store = typeof import('./kitchenProfile');
type Tab = { ks: Store; pk: { set: (v: string) => void } };

async function openTab(): Promise<Tab> {
  vi.resetModules();
  // Each tab has its own signed-in account store.
  const { writable } = await import('svelte/store');
  const userPublickey = writable('');
  vi.doMock('$lib/nostr', () => ({ ndk: writable({}), userPublickey }));
  const ks = await import('./kitchenProfile');
  ks.kitchenProfileFlag.set(true);
  ks.cheffyAutoMemoryFlag.set(true);
  return { ks, pk: userPublickey };
}

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const KETO = { id: 'keto' as const, maxCarbsPerServing: 20 };

let A: Tab;
let B: Tab;

beforeEach(async () => {
  store.clear();
  A = await openTab();
  B = await openTab();
  A.pk.set(ALICE);
  B.pk.set(ALICE);
});

describe('automatic memory turned off in another tab', () => {
  it('tab B respects it at once and never turns it back on', () => {
    expect(get(B.ks.cheffyAutoMemory)).toBe(true);
    A.ks.setAutoMemory(false);
    // No storage event: B's message still checks what is stored now.
    expect(B.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)).toBeNull();
    expect(get(B.ks.savedKitchenProfile)).toEqual({});
    expect(get(B.ks.cheffyAutoMemory)).toBe(false);
    // A stale write of the other setting (the intro) keeps it off.
    B.ks.dismissAutoMemoryIntro();
    expect(JSON.parse(store.get(`zc.kitchenProfile.autoMemory.v1:${ALICE}`)!)).toEqual({
      off: true,
      introDone: true
    });
    // A manual save in B doesn't turn it back on either.
    B.ks.saveKitchenProfileField('householdServings', 4, 'cheffy');
    expect(get(A.ks.autoMemorySetting)).toBe(false);
    A.ks.refreshKitchenProfile();
    expect(get(A.ks.autoMemorySetting)).toBe(false);
    expect(B.ks.rememberFromCheffyMessage('We’re a household of three now', ALICE)).toBeNull();
  });
});

describe('a dietary goal forgotten in another tab', () => {
  beforeEach(() => {
    A.ks.saveKitchenProfileField('householdServings', 4);
    A.ks.saveKitchenProfileField('dietaryGoal', KETO, 'cheffy');
    A.ks.setCheffyUsesProfile(true);
    A.ks.setCheffySharesDietaryGoal(true);
    B.ks.refreshKitchenProfile();
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toEqual({
      householdServings: 4,
      dietaryGoal: KETO
    });
    A.ks.clearKitchenProfileFieldValue('dietaryGoal');
  });

  it('tab B stops sending it in AI requests, and its consent is withdrawn', () => {
    // B never saw a storage event; its stores still hold the goal.
    expect(get(B.ks.savedKitchenProfile).dietaryGoal).toEqual(KETO);
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toEqual({
      householdServings: 4
    });
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(false);
    expect(get(B.ks.savedKitchenProfile).dietaryGoal).toBeUndefined();
  });

  it('changing household servings in tab B keeps it forgotten', () => {
    expect(B.ks.saveKitchenProfileField('householdServings', 6)).toBe(true);
    A.ks.refreshKitchenProfile();
    expect(get(A.ks.savedKitchenProfile)).toEqual({ householdServings: 6 });
    expect(get(B.ks.savedKitchenProfile)).toEqual({ householdServings: 6 });
    expect(store.get(`zc.kitchenProfile.v1:${ALICE}`)).not.toContain('keto');
  });

  it('an automatic save in tab B keeps it forgotten', () => {
    expect(B.ks.rememberFromCheffyMessage('We’re a household of three now', ALICE)).not.toBeNull();
    expect(store.get(`zc.kitchenProfile.v1:${ALICE}`)).not.toContain('keto');
  });

  it('a stale editor edit of the goal in tab B does not bring it back', () => {
    expect(
      B.ks.saveKitchenProfileField(
        'dietaryGoal',
        { id: 'keto', maxCarbsPerServing: 25 },
        'preferences',
        { onlyIfSaved: true }
      )
    ).toBe(true);
    expect(store.get(`zc.kitchenProfile.v1:${ALICE}`)).not.toContain('keto');
  });

  it('a stale "share my goal" toggle in tab B cannot give consent for a forgotten goal', () => {
    B.ks.setCheffySharesDietaryGoal(true);
    expect(store.has(`zc.kitchenProfile.cheffyGoalToggle.v1:${ALICE}`)).toBe(false);
    // Saving the goal again later still needs a fresh opt-in.
    B.ks.saveKitchenProfileField('dietaryGoal', KETO, 'cheffy');
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toEqual({
      householdServings: 4
    });
  });
});

describe('Clear all in one tab while another holds the opt-in', () => {
  beforeEach(() => {
    A.ks.saveKitchenProfileField('dietaryGoal', KETO);
    A.ks.setCheffyUsesProfile(true);
    A.ks.setCheffySharesDietaryGoal(true);
    B.ks.refreshKitchenProfile();
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(true);
    A.ks.clearKitchenProfile();
  });

  it('a goal saved in tab B (no storage event) is not shared on the old opt-in', () => {
    // B still believes the cook opted in.
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(true);
    B.ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' }, 'cheffy');
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(false);
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toBeUndefined();
    expect(A.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toBeUndefined();
  });

  it('a stale opt-in rewritten by tab B is withdrawn when tab A saves a new goal', () => {
    // B's toggle refuses (no goal saved), but even a stored "1" can't carry over.
    store.set(`zc.kitchenProfile.cheffyGoalToggle.v1:${ALICE}`, '1');
    A.ks.saveKitchenProfileField('dietaryGoal', KETO);
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toBeUndefined();
    // A fresh opt-in in either tab works.
    B.ks.setCheffySharesDietaryGoal(true);
    expect(A.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toEqual({
      dietaryGoal: KETO
    });
  });
});

describe('Undo respects newer changes made in another tab', () => {
  it('an edit in tab B, even to the same value, stops tab A’s Undo', () => {
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    expect(A.ks.canUndoAutoMemory(change)).toBe(true);
    B.ks.saveKitchenProfileField('householdServings', 5);
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
    expect(JSON.parse(store.get(`zc.kitchenProfile.v1:${ALICE}`)!).profile).toEqual({
      householdServings: 5
    });
  });

  it('a newer automatic save of the same value and note in tab B stops tab A’s Undo', () => {
    A.ks.saveKitchenProfileField('householdServings', 2);
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    B.ks.refreshKitchenProfile();
    B.ks.clearKitchenProfileFieldValue('householdServings');
    expect(B.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)).not.toBeNull();
    // Same value, same source, same day as A's change: only the revision differs.
    expect(A.ks.canUndoAutoMemory(change)).toBe(false);
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
  });

  it('a Forget in tab B stops tab A’s Undo', () => {
    A.ks.saveKitchenProfileField('householdServings', 2);
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    B.ks.clearKitchenProfileFieldValue('householdServings');
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
  });

  it('Forget everything in tab B stops tab A’s Undo, also after the same value is saved again', () => {
    A.ks.saveKitchenProfileField('householdServings', 2);
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    B.ks.forgetKitchenMemory();
    // Only the setting itself (on/off, intro seen) stays; no values, notes or revisions.
    expect([...store.keys()].filter((k) => k.includes(ALICE))).toEqual([
      `zc.kitchenProfile.autoMemory.v1:${ALICE}`
    ]);
    B.ks.rememberFromCheffyMessage('I usually cook for four', ALICE);
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
  });

  it('an Undo in tab B makes the same Undo in tab A stale', () => {
    A.ks.saveKitchenProfileField('householdServings', 2);
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    expect(B.ks.undoAutoMemory(change)).toBe('undone');
    B.ks.saveKitchenProfileField('householdServings', 4);
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
  });
});

describe('simultaneous edits of different fields', () => {
  it('neither tab overwrites the other’s field', () => {
    A.ks.saveKitchenProfileField('householdServings', 4);
    B.ks.saveKitchenProfileField('weeknightMaxMinutes', 30);
    A.ks.saveKitchenProfileField('pantryFirst', true);
    B.ks.clearKitchenProfileFieldValue('householdServings');
    A.ks.saveKitchenProfileField('weeknightMaxMinutes', 25);
    expect(JSON.parse(store.get(`zc.kitchenProfile.v1:${ALICE}`)!).profile).toEqual({
      weeknightMaxMinutes: 25,
      pantryFirst: true
    });
  });
});

describe('account switching across tabs', () => {
  it('tab B on another account is untouched by tab A, and its writes stay its own', () => {
    B.pk.set(BOB);
    A.ks.saveKitchenProfileField('householdServings', 4);
    A.ks.setAutoMemory(false);
    A.ks.saveKitchenProfileField('dietaryGoal', KETO, 'cheffy');
    A.ks.setCheffyUsesProfile(true);
    A.ks.setCheffySharesDietaryGoal(true);
    B.ks.refreshKitchenProfile();
    expect(get(B.ks.savedKitchenProfile)).toEqual({});
    expect(get(B.ks.cheffyAutoMemory)).toBe(true);
    expect(B.ks.cheffyProfileForRequest('Suggest a dinner recipe', 'chat')).toBeUndefined();
    expect(B.ks.rememberFromCheffyMessage('I usually cook for six', BOB)).not.toBeNull();
    expect(JSON.parse(store.get(`zc.kitchenProfile.v1:${ALICE}`)!).profile).toEqual({
      householdServings: 4,
      dietaryGoal: KETO
    });
  });

  it('a message from Alice can’t be saved after tab B switched to Bob', () => {
    B.pk.set(BOB);
    expect(B.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)).toBeNull();
    expect(store.has(`zc.kitchenProfile.v1:${BOB}`)).toBe(false);
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
  });

  it('Alice’s Undo is refused while Bob is signed in, in the same tab', () => {
    const change = A.ks.rememberFromCheffyMessage('I usually cook for four', ALICE)!;
    A.pk.set(BOB);
    expect(A.ks.undoAutoMemory(change)).toBe('stale');
    A.pk.set(ALICE);
    expect(A.ks.undoAutoMemory(change)).toBe('undone');
  });
});

describe('with storage events delivered, tab B’s UI follows at once', () => {
  function events(tab: Tab) {
    const handlers = new Map<string, (e: { key?: string | null }) => void>();
    tab.ks.watchOtherTabs({
      addEventListener: (t, fn) => void handlers.set(t, fn),
      removeEventListener: (t) => void handlers.delete(t)
    });
    return (key: string | null) => handlers.get('storage')?.({ key });
  }

  it('setting, forgotten goal and withdrawn consent all show in tab B', () => {
    const fire = events(B);
    A.ks.saveKitchenProfileField('dietaryGoal', KETO, 'cheffy');
    A.ks.setCheffyUsesProfile(true);
    A.ks.setCheffySharesDietaryGoal(true);
    fire(`zc.kitchenProfile.v1:${ALICE}`);
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(true);

    A.ks.setAutoMemory(false);
    fire(`zc.kitchenProfile.autoMemory.v1:${ALICE}`);
    expect(get(B.ks.autoMemorySetting)).toBe(false);
    expect(get(B.ks.autoMemoryIntroVisible)).toBe(false);

    A.ks.clearKitchenProfileFieldValue('dietaryGoal');
    fire(`zc.kitchenProfile.v1:${ALICE}`);
    expect(get(B.ks.savedKitchenProfile).dietaryGoal).toBeUndefined();
    expect(get(B.ks.cheffySharesDietaryGoal)).toBe(false);

    // Clearing all site storage (key null) empties tab B too.
    A.ks.saveKitchenProfileField('householdServings', 4);
    store.clear();
    fire(null);
    expect(get(B.ks.savedKitchenProfile)).toEqual({});
    expect(get(B.ks.autoMemorySetting)).toBe(true);
  });

  it('unrelated keys do not refresh', () => {
    const fire = events(B);
    A.ks.saveKitchenProfileField('householdServings', 4);
    fire('some.other.key');
    expect(get(B.ks.savedKitchenProfile)).toEqual({});
  });
});
