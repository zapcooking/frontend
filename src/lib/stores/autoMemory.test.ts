/**
 * Automatic cooking memory, end to end on the client with fixtures:
 * synthetic accounts, synthetic localStorage, mocked signer and a mocked
 * AI response. Messages go through the real floating-messenger chat store
 * (`sendCheffy`); the /cheffy page calls the same `rememberFromCheffyMessage`.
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
const { detectRememberSuggestions, pendingRememberSuggestions } = await import(
  '$lib/kitchenProfile/cheffy'
);

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);
const TODAY = localDay();
const AUTO = { source: 'cheffy-auto', on: TODAY };

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function bodies(): Array<{ kitchenProfile?: Record<string, unknown> }> {
  return fetchMock.mock.calls
    .filter((c: unknown[]) => c[0] === '/api/zappy')
    .map((c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string));
}

async function say(message: string) {
  await chat.sendCheffy(message);
  return get(chat.cheffyMemoryChange);
}

beforeEach(() => {
  store.clear();
  ks.kitchenProfileFlag.set(true);
  ks.cheffyAutoMemoryFlag.set(true);
  userPublickey.set('');
  chat.cheffyThread.set([]);
  chat.cheffyLoading.set(false);
  chat.cheffyExperienceMode.set(false);
  chat.cheffyMemoryChange.set(null);
  fetchMock.mockReset().mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, output: 'Synthetic Cheffy reply' })
  }));
});

describe('automatic saves from the cook’s own messages', () => {
  it('“I usually cook for four” saves 4 servings with automatic-source metadata', async () => {
    userPublickey.set(ALICE);
    const change = await say('I usually cook for four. What should we have for dinner?');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(get(ks.kitchenProfileMeta)).toEqual({ householdServings: AUTO });
    expect(change).toMatchObject({
      pubkey: ALICE,
      entries: [{ field: 'householdServings', before: {}, after: { value: 4, note: AUTO } }]
    });
  });

  it('“I try to keep weeknight dinners under 30 minutes” saves 30 minutes', async () => {
    userPublickey.set(ALICE);
    await say('I try to keep weeknight dinners under 30 minutes');
    expect(get(ks.savedKitchenProfile)).toEqual({ weeknightMaxMinutes: 30 });
    expect(get(ks.kitchenProfileMeta)).toEqual({ weeknightMaxMinutes: AUTO });
  });

  it('“We’re a household of three now” updates 4 → 3 and records what it replaced', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4, 'preferences');
    const change = await say('We’re a household of three now');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 3 });
    expect(change?.entries[0].before).toEqual({
      value: 4,
      note: { source: 'preferences', on: TODAY }
    });
  });

  it('one-time requests apply to that message only and are never saved', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 30);
    ks.setCheffyUsesProfile(true);
    expect(await say('Dinner for two tonight')).toBeNull();
    expect(await say('Keep this week’s dinners under 25 minutes')).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4, weeknightMaxMinutes: 30 });
    // The saved values aren't sent where the message asks for something else.
    const [first, second] = bodies();
    expect(first.kitchenProfile?.householdServings).toBeUndefined();
    expect(second.kitchenProfile?.weeknightMaxMinutes).toBeUndefined();
  });

  it('questions, hypotheticals, negations and unclear statements never save', async () => {
    userPublickey.set(ALICE);
    for (const m of [
      'Do we usually cook for 4?',
      'If we cook for 6, how much pasta?',
      'I don’t usually cook for four',
      'We usually cook for 3 or 4',
      'Should weeknight dinners be under 30 minutes?'
    ]) {
      expect(await say(m)).toBeNull();
    }
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
  });

  it('a repeated statement matching the saved value changes nothing, not even the metadata', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4, 'preferences');
    const before = store.get(`zc.kitchenProfile.v1:${ALICE}`);
    expect(await say('I usually cook for four')).toBeNull();
    expect(store.get(`zc.kitchenProfile.v1:${ALICE}`)).toBe(before);
    expect(get(ks.kitchenProfileMeta).householdServings?.source).toBe('preferences');
  });

  it('stores only structured values and source metadata, never message text', async () => {
    userPublickey.set(ALICE);
    await say('I usually cook for four. Secret-ish note: we love anchovies');
    const saved = [...store.entries()].filter(([k]) => k.startsWith('zc.kitchenProfile'));
    for (const [, v] of saved) {
      expect(v).not.toMatch(/anchov|usually|four/i);
    }
    expect(JSON.parse(store.get(`zc.kitchenProfile.v1:${ALICE}`)!)).toEqual({
      v: 1,
      profile: { householdServings: 4 },
      meta: { householdServings: AUTO }
    });
  });

  it('runs before any network call and needs no AI response', async () => {
    userPublickey.set(ALICE);
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    await say('I usually cook for four');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });
});

describe('Undo', () => {
  it('removes a new entry when there was no previous value', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    expect(ks.canUndoAutoMemory(change)).toBe(true);
    expect(ks.undoAutoMemory(change)).toBe('undone');
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(ks.kitchenProfileMeta)).toEqual({});
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
    // A second Undo does nothing.
    expect(ks.undoAutoMemory(change)).toBe('stale');
  });

  it('restores the previous value and its metadata', async () => {
    userPublickey.set(ALICE);
    store.set(
      `zc.kitchenProfile.v1:${ALICE}`,
      JSON.stringify({
        v: 1,
        profile: { householdServings: 4 },
        meta: { householdServings: { source: 'cheffy', on: '2026-11-02' } }
      })
    );
    userPublickey.set(BOB);
    userPublickey.set(ALICE); // re-read the seeded entry
    const change = (await say('We’re a household of three now'))!;
    expect(ks.undoAutoMemory(change)).toBe('undone');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(get(ks.kitchenProfileMeta)).toEqual({
      householdServings: { source: 'cheffy', on: '2026-11-02' }
    });
  });

  it('an older Undo never overwrites a newer automatic change', async () => {
    userPublickey.set(ALICE);
    const first = (await say('I usually cook for four'))!;
    const second = (await say('We’re a household of three now'))!;
    expect(ks.canUndoAutoMemory(first)).toBe(false);
    expect(ks.undoAutoMemory(first)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 3 });
    // The newer one still undoes, back to 4.
    expect(ks.undoAutoMemory(second)).toBe('undone');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });

  it('an older Undo never overwrites a newer change that stored the same value again', async () => {
    userPublickey.set(ALICE);
    const first = (await say('I usually cook for four'))!;
    await say('We’re a household of three now');
    await say('We usually cook for 4'); // back to 4, same source, same day
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(ks.undoAutoMemory(first)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });

  it('an older Undo never overwrites an edit in Preferences', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    ks.saveKitchenProfileField('householdServings', 6, 'preferences');
    expect(ks.undoAutoMemory(change)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 6 });
  });

  it('an older Undo never removes the same value saved again explicitly (PR #1072 third review)', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    // A stale editor (or the card) explicitly saves the value already stored.
    expect(ks.saveKitchenProfileField('householdServings', 4, 'preferences')).toBe(true);
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(ks.canUndoAutoMemory(change)).toBe(false);
    expect(ks.undoAutoMemory(change)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });

  it('the same automatic statement again leaves the first Undo working', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    expect(await say('We usually cook for 4')).toBeNull();
    expect(ks.canUndoAutoMemory(change)).toBe(true);
    expect(ks.undoAutoMemory(change)).toBe('undone');
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('undoes only the fields it still owns', async () => {
    userPublickey.set(ALICE);
    const change = (await say(
      'We usually cook for 4. I keep weeknight dinners under 30 minutes.'
    ))!;
    expect(change.entries.map((e) => e.field)).toEqual(['householdServings', 'weeknightMaxMinutes']);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 45, 'preferences');
    expect(ks.undoAutoMemory(change)).toBe('undone');
    expect(get(ks.savedKitchenProfile)).toEqual({ weeknightMaxMinutes: 45 });
  });

  it('after Undo the Remember card is told to skip the field for that message', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    ks.undoAutoMemory(change);
    const skip = change.entries.map((e) => e.field) as string[];
    const offers = pendingRememberSuggestions(
      get(ks.savedKitchenProfile),
      detectRememberSuggestions('I usually cook for four')
    ).filter((s) => !skip.includes(s.field));
    expect(offers).toEqual([]);
  });
});

describe('accounts', () => {
  it('saves under the signed-in account only; another account cannot undo it', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    userPublickey.set(BOB);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(chat.cheffyMemoryChange)).toBeNull(); // the messenger drops the notice
    expect(ks.canUndoAutoMemory(change)).toBe(false);
    expect(ks.undoAutoMemory(change)).toBe('stale');
    await say('We’re a household of three now');
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 3 });
    userPublickey.set(ALICE);
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });

  it('the setting and the explanation are per account', () => {
    userPublickey.set(ALICE);
    ks.setAutoMemory(false);
    ks.dismissAutoMemoryIntro();
    userPublickey.set(BOB);
    expect(get(ks.autoMemorySetting)).toBe(true);
    expect(get(ks.autoMemoryIntroVisible)).toBe(true);
    userPublickey.set(ALICE);
    expect(get(ks.autoMemorySetting)).toBe(false);
  });

  it('signed out: nothing is saved', async () => {
    expect(ks.rememberFromCheffyMessage('I usually cook for four')).toBeNull();
    expect(store.size).toBe(0);
  });
});

describe('the setting', () => {
  it('turned off: no automatic saves; existing entries stay editable and forgettable', async () => {
    userPublickey.set(ALICE);
    await say('I usually cook for four');
    ks.setAutoMemory(false);
    expect(get(ks.cheffyAutoMemory)).toBe(false);
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
    expect(await say('We’re a household of three now')).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    // The manual confirmation flow is still there for that message.
    expect(
      pendingRememberSuggestions(
        get(ks.savedKitchenProfile),
        detectRememberSuggestions('We’re a household of three now')
      )
    ).toEqual([{ field: 'householdServings', value: 3, current: 4 }]);
    expect(ks.saveKitchenProfileField('householdServings', 5, 'preferences')).toBe(true);
    expect(ks.clearKitchenProfileFieldValue('householdServings')).toBe(true);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    ks.setAutoMemory(true);
    expect(get(ks.cheffyAutoMemory)).toBe(true);
  });

  it('flag off: nothing automatic, no note', async () => {
    userPublickey.set(ALICE);
    ks.kitchenProfileFlag.set(false);
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
    expect(ks.rememberFromCheffyMessage('I usually cook for four')).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('the explanation shows until dismissed or until the first automatic save', async () => {
    userPublickey.set(ALICE);
    expect(get(ks.autoMemoryIntroVisible)).toBe(true);
    await say('What can I make with eggs?');
    expect(get(ks.autoMemoryIntroVisible)).toBe(true);
    await say('I usually cook for four');
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
    userPublickey.set(BOB);
    expect(get(ks.autoMemoryIntroVisible)).toBe(true);
    ks.dismissAutoMemoryIntro();
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
    // Forgetting memories keeps the setting and the dismissal.
    ks.forgetKitchenMemory();
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
  });
});

describe('dietary goals stay on the explicit confirmation path', () => {
  it('“Remember that I eat keto” is not saved automatically; Remember saves it; sharing stays off', async () => {
    userPublickey.set(ALICE);
    ks.setCheffyUsesProfile(true);
    expect(await say('Remember that I eat keto, under 20g carbs')).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({});
    const offers = pendingRememberSuggestions(
      get(ks.savedKitchenProfile),
      detectRememberSuggestions('Remember that I eat keto, under 20g carbs')
    );
    expect(offers).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto', maxCarbsPerServing: 20 }, current: undefined }
    ]);
    // What the card's Save does.
    ks.saveKitchenProfileField('dietaryGoal', offers[0].value, 'cheffy');
    expect(get(ks.kitchenProfileMeta).dietaryGoal?.source).toBe('cheffy');
    // The separate opt-in is still off, so the goal is not sent.
    fetchMock.mockClear();
    await say('Give me a dinner recipe');
    expect(bodies()[0].kitchenProfile?.dietaryGoal).toBeUndefined();
    ks.setCheffySharesDietaryGoal(true);
    fetchMock.mockClear();
    await say('Give me another dinner recipe');
    expect(bodies()[0].kitchenProfile?.dietaryGoal).toEqual({ id: 'keto', maxCarbsPerServing: 20 });
  });

  it('an automatic save never turns on sharing with chat', async () => {
    userPublickey.set(ALICE);
    await say('I usually cook for four');
    expect(get(ks.cheffyUsesProfile)).toBe(false);
    fetchMock.mockClear();
    await say('Give me a dinner recipe');
    expect(bodies()[0].kitchenProfile).toBeUndefined();
  });
});

describe('PR #1072 review', () => {
  it('Undo cannot bring back a preference the cook forgot', async () => {
    userPublickey.set(ALICE);
    const change = (await say('I usually cook for four'))!;
    expect(ks.clearKitchenProfileFieldValue('householdServings')).toBe(true);
    expect(ks.canUndoAutoMemory(change)).toBe(false);
    expect(ks.undoAutoMemory(change)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('Undo of an update cannot overwrite a later Forget', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4, 'preferences');
    const change = (await say('We’re a household of three now'))!;
    ks.clearKitchenProfileFieldValue('householdServings');
    expect(ks.undoAutoMemory(change)).toBe('stale');
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('repeating a saved statement produces no second notice', async () => {
    userPublickey.set(ALICE);
    expect(await say('I usually cook for four')).not.toBeNull();
    expect(await say('I usually cook for four')).toBeNull();
    expect(await say('We usually cook for 4 people')).toBeNull();
  });

  it('the reported misreadings never save anything', async () => {
    userPublickey.set(ALICE);
    for (const m of [
      'I usually cook for 15 minutes.',
      'I cook for 10 minutes on weeknights.',
      'I cook for two every Tuesday.',
      'If we cook for six, how much rice?',
      'I usually cook for 2 to 4 people.'
    ]) {
      expect(await say(m)).toBeNull();
    }
    expect(get(ks.savedKitchenProfile)).toEqual({});
    await say("I usually cook for four, but tonight it's just two.");
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
  });

  it('PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED off: no automatic saves, no note; the rest of cooking preferences works', async () => {
    userPublickey.set(ALICE);
    ks.cheffyAutoMemoryFlag.set(false);
    expect(get(ks.cheffyAutoMemoryAvailable)).toBe(false);
    expect(get(ks.cheffyAutoMemory)).toBe(false);
    expect(get(ks.autoMemoryIntroVisible)).toBe(false);
    expect(await say('I usually cook for four')).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({});
    // Manual saves, sharing and the planner profile are untouched by this flag.
    expect(ks.saveKitchenProfileField('householdServings', 4, 'cheffy')).toBe(true);
    expect(get(ks.activeKitchenProfile)).toEqual({ householdServings: 4 });
    ks.setCheffyUsesProfile(true);
    expect(get(ks.cheffyUsesProfile)).toBe(true);
  });

  it('kitchen profile flag off turns automatic memory off even with its own flag on', () => {
    userPublickey.set(ALICE);
    ks.kitchenProfileFlag.set(false);
    ks.cheffyAutoMemoryFlag.set(true);
    expect(get(ks.cheffyAutoMemoryAvailable)).toBe(false);
    expect(ks.rememberFromCheffyMessage('I usually cook for four')).toBeNull();
  });

  it('a message for another account is never saved', () => {
    userPublickey.set(ALICE);
    expect(ks.rememberFromCheffyMessage('I usually cook for four', BOB)).toBeNull();
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });
});

describe('PR #1072 second review', () => {
  it('an explicit refusal anywhere in the message saves nothing and offers no card', async () => {
    userPublickey.set(ALICE);
    for (const m of [
      "I usually cook for four. Please don't save this.",
      "Don't remember this: I usually cook for six.",
      "I usually cook for four, but don't remember that."
    ]) {
      expect(await say(m), m).toBeNull();
      expect(detectRememberSuggestions(m), m).toEqual([]);
    }
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });

  it('decimal durations save nothing and offer no card', async () => {
    userPublickey.set(ALICE);
    for (const m of ['I usually cook for 1.5 hours.', 'I usually cook for 2.5 hours on Sundays.']) {
      expect(await say(m), m).toBeNull();
      expect(detectRememberSuggestions(m), m).toEqual([]);
    }
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });
});

