/**
 * Organic memory, end to end on the client with fixtures (synthetic
 * accounts, synthetic localStorage, mocked signer and provider):
 * accept, dismiss, edit, forget, one-time overrides, account switching.
 * Cheffy request bodies are captured from the real chat store.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
// The stored session has settled as the signed-in account (see #1066 tests).
vi.mock('$lib/auth/sessionReady', () => ({ sessionReadyFor: vi.fn(async () => 'ready') }));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: vi.fn(async () => 'Nostr synthetic') }));
vi.mock('$lib/photoAsk', () => ({
  askAboutPhoto: vi.fn(),
  fileToBase64: vi.fn(),
  isPhotoAskRetryable: () => false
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

const { userPublickey } = await import('$lib/nostr');
const ks = await import('./kitchenProfile');
const chat = await import('./cheffyChat');
const { localDay } = await import('$lib/kitchenProfile/profile');
const { detectRememberSuggestions } = await import('$lib/kitchenProfile/cheffy');

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const TODAY = localDay();

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function bodies(): any[] {
  return fetchMock.mock.calls
    .filter((c: unknown[]) => c[0] === '/api/zappy')
    .map((c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string));
}

/** Three quick weeknight dinners picked by the cook in the planner. */
function pickQuickDinners() {
  ks.recordDeliberateDinnerPick({ weekId: '2026-W50', day: 'mon', slot: 'dinner', minutes: 20 });
  ks.recordDeliberateDinnerPick({ weekId: '2026-W50', day: 'wed', slot: 'dinner', minutes: 30 });
  ks.recordDeliberateDinnerPick({ weekId: '2026-W51', day: 'tue', slot: 'dinner', minutes: 25 });
}

/** "Remember this": what the card does on Save for the cook's message. */
function rememberFrom(message: string) {
  for (const s of detectRememberSuggestions(message)) {
    expect(ks.saveKitchenProfileField(s.field, s.value, 'cheffy')).toBe(true);
  }
}

beforeEach(() => {
  store.clear();
  ks.kitchenProfileFlag.set(true);
  userPublickey.set('');
  chat.cheffyThread.set([]);
  chat.cheffyLoading.set(false);
  chat.cheffyExperienceMode.set(false);
  fetchMock.mockReset().mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, output: 'Synthetic Cheffy reply' })
  }));
});

describe('saving through Cheffy (acceptance)', () => {
  it('a lasting statement saves on Save and records how it was learned', () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(get(ks.kitchenProfileMeta)).toEqual({ householdServings: { source: 'cheffy', on: TODAY } });
  });

  it('a one-time request is never offered, so nothing is saved', () => {
    userPublickey.set(ALICE);
    expect(detectRememberSuggestions('Dinner for 6 tonight')).toEqual([]);
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });
});

describe('weeknight limit suggestion', () => {
  it('appears only from deliberate picks, explains itself, and saves only on accept', () => {
    userPublickey.set(ALICE);
    expect(get(ks.weeknightSuggestion)).toBeNull();
    pickQuickDinners();
    const s = get(ks.weeknightSuggestion);
    expect(s).toMatchObject({ minutes: 30, quickPicks: 3 });
    expect(get(ks.savedKitchenProfile)).toEqual({}); // nothing saved yet

    expect(ks.acceptWeeknightSuggestion()).toBe(true);
    expect(get(ks.savedKitchenProfile)).toEqual({ weeknightMaxMinutes: 30 });
    expect(get(ks.kitchenProfileMeta).weeknightMaxMinutes).toEqual({ source: 'suggestion', on: TODAY });
    expect(get(ks.weeknightSuggestion)).toBeNull();
    // Picks aren't needed once the limit is saved.
    expect(get(ks.kitchenSignals).picks).toEqual([]);
  });

  it('dismissal stops it and drops the picks; later picks are not even recorded', () => {
    userPublickey.set(ALICE);
    pickQuickDinners();
    expect(ks.dismissWeeknightSuggestion()).toBe(true);
    expect(get(ks.weeknightSuggestion)).toBeNull();
    expect(get(ks.kitchenSignals)).toEqual({ picks: [], dismissedWeeknightLimit: TODAY });
    expect(
      ks.recordDeliberateDinnerPick({ weekId: '2026-W51', day: 'thu', slot: 'dinner', minutes: 15 })
    ).toBe(false);
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('never overwrites a saved limit, and nothing is recorded while one is saved', () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 45);
    pickQuickDinners();
    expect(get(ks.kitchenSignals).picks).toEqual([]);
    expect(get(ks.weeknightSuggestion)).toBeNull();
    expect(ks.acceptWeeknightSuggestion()).toBe(false);
    expect(get(ks.savedKitchenProfile)).toEqual({ weeknightMaxMinutes: 45 });
  });

  it('flag off: nothing recorded, no suggestion', () => {
    userPublickey.set(ALICE);
    ks.kitchenProfileFlag.set(false);
    pickQuickDinners();
    expect(store.size).toBe(0);
    ks.kitchenProfileFlag.set(true);
    expect(get(ks.weeknightSuggestion)).toBeNull();
  });
});

describe('editing', () => {
  it('re-saving the same value keeps how it was learned; a new value records the edit', () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    ks.saveKitchenProfileField('householdServings', 4); // editor Save with no change
    expect(get(ks.kitchenProfileMeta).householdServings?.source).toBe('cheffy');
    ks.saveKitchenProfileField('householdServings', 3); // edited in Preferences
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 3 });
    expect(get(ks.kitchenProfileMeta).householdServings).toEqual({ source: 'preferences', on: TODAY });
  });

  it('Remember with a different value replaces only after the tap (the card shows Replace)', () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4);
    // Detecting a new value changes nothing by itself.
    expect(detectRememberSuggestions('We usually cook for 5')).toEqual([{ field: 'householdServings', value: 5 }]);
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });
});

describe('forgetting', () => {
  it('Forget one preference removes the value and its note; forgetting the weeknight limit drops picks', () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    ks.recordDeliberateDinnerPick({ weekId: '2026-W51', day: 'mon', slot: 'dinner', minutes: 20 });
    expect(get(ks.kitchenSignals).picks).toHaveLength(1);
    ks.clearKitchenProfileFieldValue('householdServings');
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(ks.kitchenProfileMeta)).toEqual({});
    expect(get(ks.kitchenSignals).picks).toHaveLength(1); // unrelated to servings
    ks.saveKitchenProfileField('weeknightMaxMinutes', 30);
    ks.clearKitchenProfileFieldValue('weeknightMaxMinutes');
    expect(get(ks.kitchenSignals).picks).toEqual([]);
  });

  it('Forget everything clears preferences, notes, picks and dismissals from the device', () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    ks.dismissWeeknightSuggestion();
    expect(store.size).toBeGreaterThan(0);
    expect(ks.forgetKitchenMemory()).toBe(true);
    expect(store.size).toBe(0);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(ks.kitchenSignals)).toEqual({ picks: [] });
  });
});

describe('one-time requests win for the current chat', () => {
  it('a later message in the same chat omits the overridden saved value; Start over restores it', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4);
    ks.saveKitchenProfileField('pantryFirst', true);
    ks.setCheffyUsesProfile(true);

    await chat.sendCheffy('Dinner for 6 tonight please', 'chat');
    await chat.sendCheffy('Something with chicken for dinner?', 'chat');
    let [first, second] = bodies();
    expect(first.kitchenProfile).toEqual({ pantryFirst: true });
    expect(second.kitchenProfile).toEqual({ pantryFirst: true });
    // The saved value is untouched.
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4, pantryFirst: true });

    chat.startOverCheffy();
    fetchMock.mockClear();
    await chat.sendCheffy('Something with chicken for dinner?', 'chat');
    [first] = bodies();
    expect(first.kitchenProfile).toEqual({ householdServings: 4, pantryFirst: true });
  });

  it('requests never carry notes, signals or the whole profile', async () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    ks.saveKitchenProfileField('weeknightMaxMinutes', 30);
    pickQuickDinners(); // ignored: limit saved
    ks.setCheffyUsesProfile(true);
    await chat.sendCheffy('Give me a breakfast recipe', 'chat');
    const [body] = bodies();
    expect(body.kitchenProfile).toEqual({ householdServings: 4 }); // breakfast: no weeknight limit
    const wire = JSON.stringify(body);
    expect(wire).not.toMatch(/source|cheffy"|suggestion|picks|minutes"|2026-W/);
  });
});

describe('account switching', () => {
  it("each account sees only its own memory, notes, picks and suggestion", () => {
    userPublickey.set(ALICE);
    rememberFrom('We usually cook for 4');
    pickQuickDinners();
    expect(get(ks.weeknightSuggestion)).not.toBeNull();

    userPublickey.set(BOB);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(ks.kitchenProfileMeta)).toEqual({});
    expect(get(ks.kitchenSignals)).toEqual({ picks: [] });
    expect(get(ks.weeknightSuggestion)).toBeNull();
    expect(ks.acceptWeeknightSuggestion()).toBe(false);
    ks.forgetKitchenMemory(); // Bob forgetting doesn't touch Alice

    userPublickey.set('');
    expect(get(ks.weeknightSuggestion)).toBeNull();
    expect(ks.recordDeliberateDinnerPick({ weekId: '2026-W51', day: 'thu', slot: 'dinner', minutes: 20 })).toBe(false);

    userPublickey.set(ALICE);
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(get(ks.kitchenProfileMeta).householdServings?.source).toBe('cheffy');
    expect(get(ks.weeknightSuggestion)).toMatchObject({ minutes: 30 });
  });
});

describe('PR #1067 review: picks survive unrelated saves; withdrawn picks; pruning on load', () => {
  it('saving Preferences with the limit left blank keeps the picks and the suggestion', () => {
    userPublickey.set(ALICE);
    pickQuickDinners();
    // What the editor's Save does with servings set and the limit blank.
    ks.saveKitchenProfileField('householdServings', 3);
    ks.clearKitchenProfileFieldValue('weeknightMaxMinutes');
    expect(get(ks.kitchenSignals).picks).toHaveLength(3);
    expect(get(ks.weeknightSuggestion)).toMatchObject({ minutes: 30 });
  });

  it('clearing or replacing a picked weeknight dinner takes its pick back', () => {
    userPublickey.set(ALICE);
    pickQuickDinners();
    expect(ks.withdrawDeliberateDinnerPick({ weekId: '2026-W50', day: 'mon', slot: 'dinner' })).toBe(true);
    expect(get(ks.weeknightSuggestion)).toBeNull();
    ks.recordDeliberateDinnerPick({ weekId: '2026-W50', day: 'mon', slot: 'dinner', minutes: 20 });
    expect(get(ks.weeknightSuggestion)).not.toBeNull();
    // Replaced with a recipe whose time is unknown.
    ks.recordDeliberateDinnerPick({ weekId: '2026-W50', day: 'wed', slot: 'dinner', minutes: null });
    expect(get(ks.kitchenSignals).picks.map((p) => p.slot).sort()).toEqual(['2026-W50:mon', '2026-W51:tue']);
    expect(get(ks.weeknightSuggestion)).toBeNull();
  });

  it('expired picks are removed from storage when the account loads', () => {
    store.set(
      'zc.kitchenProfile.signals.v1:' + ALICE,
      JSON.stringify({ v: 1, picks: [{ slot: '2026-W30:mon', minutes: 20, on: '2026-07-20' }] })
    );
    userPublickey.set(ALICE);
    expect(get(ks.kitchenSignals).picks).toEqual([]);
    expect(store.has('zc.kitchenProfile.signals.v1:' + ALICE)).toBe(false);
  });
});
