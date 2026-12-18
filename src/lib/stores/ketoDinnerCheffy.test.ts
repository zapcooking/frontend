/**
 * Keto dinners from Cheffy, on the real chat and profile stores (synthetic
 * accounts and localStorage, mocked signer and provider). Captures every
 * /api/zappy request body.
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
const handoff = await import('./ketoDraftHandoff');
const { detectRememberSuggestions, parseCheffyProfilePayload, cheffyProfileSystemNote } = await import(
  '$lib/kitchenProfile/cheffy'
);
const { localDay } = await import('$lib/kitchenProfile/profile');

const ALICE = 'a1'.repeat(32);
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function bodies(): any[] {
  return fetchMock.mock.calls
    .filter((c: unknown[]) => c[0] === '/api/zappy')
    .map((c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string));
}

function rememberFrom(message: string) {
  const offers = detectRememberSuggestions(message);
  for (const s of offers) expect(ks.saveKitchenProfileField(s.field, s.value, 'cheffy')).toBe(true);
  return offers;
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

describe('asking Cheffy for keto-friendly dinners this week', () => {
  it('is answered on the device: no AI call, nothing saved', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 4);
    const before = new Map(store);
    await chat.sendCheffy('Keto-friendly dinners for 6 this week');
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = get(chat.cheffyThread);
    expect(thread.map((m) => [m.role, m.kind, m.localOnly])).toEqual([
      ['user', 'text', true],
      ['cheffy', 'plan-draft', true]
    ]);
    expect(thread[1].ask).toMatchObject({ week: 'this', servings: 6 });
    // The one-week servings never reach the saved profile.
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 4 });
    expect(new Map(store)).toEqual(before);
  });

  it('the local exchange is never sent as history', async () => {
    userPublickey.set(ALICE);
    await chat.sendCheffy('Keto-friendly dinners this week');
    await chat.sendCheffy('How do I sear scallops?');
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0].messages).toEqual([]);
    expect(JSON.stringify(bodies()[0])).not.toMatch(/keto/i);
  });

  it('"Ask Cheffy in chat instead" sends it as a normal chat turn', async () => {
    userPublickey.set(ALICE);
    await chat.sendCheffy('Keto-friendly dinners this week');
    const draftId = get(chat.cheffyThread)[1].id;
    await chat.chatInsteadOfPlanDraft(draftId);
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0].prompt).toBe('Keto-friendly dinners this week');
    expect(get(chat.cheffyThread).some((m) => m.kind === 'plan-draft')).toBe(false);
  });

  it('with the beta flag off, Cheffy behaves exactly as before', async () => {
    ks.kitchenProfileFlag.set(false);
    userPublickey.set(ALICE);
    await chat.sendCheffy('Keto-friendly dinners this week');
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toEqual({ prompt: 'Keto-friendly dinners this week', mode: 'chat', messages: [] });
  });

  it('the planner hand-off is in memory and taken once', () => {
    handoff.handOffKetoDraft({ week: 'this', netCarbsMentioned: false, carbLimit: 15 });
    expect(get(handoff.ketoDraftPending)).toBe(true);
    expect(handoff.takeKetoDraftHandoff()).toEqual({ week: 'this', netCarbsMentioned: false, carbLimit: 15 });
    expect(handoff.takeKetoDraftHandoff()).toBeNull();
    expect(store.size).toBe(0);
  });
});

describe('remembering the dietary goal: automatic memory flag off (explicit ask only)', () => {
  for (const m of [
    'Keto-friendly dinners this week',
    'I eat keto',
    'We are low carb these days',
    'Remember that I want keto dinners this week',
    "Don't save keto as my goal"
  ]) {
    it(`"${m}" offers nothing`, () => {
      expect(
        detectRememberSuggestions(m, { naturalDiet: false }).filter((s) => s.field === 'dietaryGoal')
      ).toEqual([]);
    });
  }
});

describe('remembering the dietary goal: natural statements (automatic memory flag on)', () => {
  for (const m of ['I eat keto.', "I'm following a low-carb diet.", "I'm trying to eat keto.", 'We are low carb these days']) {
    it(`"${m}" offers keto-friendly (to confirm, never saved on its own)`, () => {
      expect(detectRememberSuggestions(m)).toEqual([{ field: 'dietaryGoal', value: { id: 'keto' } }]);
    });
  }
  for (const m of [
    'Keto-friendly dinners this week',
    'Remember that I want keto dinners this week',
    "Don't save keto as my goal",
    "I'm not keto",
    'I used to eat keto',
    'My husband eats keto',
    'Should I eat keto?',
    "I'm thinking about going keto",
    "I'm eating keto this week",
    "I'm vegan",
    "I'm allergic to peanuts",
    "I'm diabetic"
  ]) {
    it(`"${m}" offers nothing`, () => {
      expect(detectRememberSuggestions(m)).toEqual([]);
    });
  }

  it('an explicit ask offers it, with a total-carb limit when stated', () => {
    expect(detectRememberSuggestions('Please remember that I eat keto')).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto' } }
    ]);
    expect(detectRememberSuggestions('Remember I keep low carb, under 20g carbs per meal')).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto', maxCarbsPerServing: 20 } }
    ]);
    // "At most" includes the number; "under" doesn't.
    expect(detectRememberSuggestions('Remember that I eat keto, at most 25g carbs')).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto', maxCarbsPerServing: 25, carbLimitAtMost: true } }
    ]);
    // Net carbs aren't supported: the goal is offered without a limit.
    expect(detectRememberSuggestions('Save keto as my goal, 20g net carbs')).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto' } }
    ]);
  });

  it('saving records it as learned from Cheffy; editing and forgetting work like any preference', () => {
    userPublickey.set(ALICE);
    rememberFrom('Please remember that I eat keto');
    expect(get(ks.savedKitchenProfile)).toEqual({ dietaryGoal: { id: 'keto' } });
    expect(get(ks.kitchenProfileMeta).dietaryGoal).toEqual({ source: 'cheffy', on: localDay() });

    // Same value again keeps "learned from Cheffy"; a new value is an edit.
    ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' });
    expect(get(ks.kitchenProfileMeta).dietaryGoal?.source).toBe('cheffy');
    ks.saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 25 });
    expect(get(ks.kitchenProfileMeta).dietaryGoal?.source).toBe('preferences');

    expect(ks.clearKitchenProfileFieldValue('dietaryGoal')).toBe(true);
    expect(get(ks.savedKitchenProfile)).toEqual({});
  });
});

describe('sending the saved goal to the AI provider needs its own opt-in', () => {
  function setup() {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 3);
    ks.saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 20 });
    ks.setCheffyUsesProfile(true);
  }

  it('"Use my cooking preferences" alone never sends it', async () => {
    setup();
    await chat.sendCheffy('Suggest a dinner recipe');
    expect(bodies()[0].kitchenProfile).toEqual({ householdServings: 3 });
  });

  it('with "Also share my dietary goal" on, recipe requests carry it', async () => {
    setup();
    ks.setCheffySharesDietaryGoal(true);
    await chat.sendCheffy('Suggest a dinner recipe');
    expect(bodies()[0].kitchenProfile).toEqual({
      householdServings: 3,
      dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 }
    });
  });

  it('a non-keto request this time drops it; technique questions never carry it', async () => {
    setup();
    ks.setCheffySharesDietaryGoal(true);
    await chat.sendCheffy("It's a cheat day, suggest a pasta dinner");
    expect(bodies()[0].kitchenProfile?.dietaryGoal).toBeUndefined();
    chat.cheffyThread.set([]);
    await chat.sendCheffy('How do I sear scallops?');
    expect(bodies()[1].kitchenProfile).toBeUndefined();
  });

  it('forgetting the goal withdraws the opt-in, so a later goal is not sent without asking again', async () => {
    setup();
    ks.setCheffySharesDietaryGoal(true);
    ks.clearKitchenProfileFieldValue('dietaryGoal');
    expect(get(ks.cheffySharesDietaryGoal)).toBe(false);
    ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' });
    await chat.sendCheffy('Suggest a dinner recipe');
    expect(bodies()[0].kitchenProfile).toEqual({ householdServings: 3 });
  });

  it('Forget everything also withdraws it', () => {
    setup();
    ks.setCheffySharesDietaryGoal(true);
    expect(ks.forgetKitchenMemory()).toBe(true);
    expect(get(ks.cheffySharesDietaryGoal)).toBe(false);
    expect([...store.keys()].filter((k) => k.includes('cheffyGoalToggle'))).toEqual([]);
  });

  it('Clear all also withdraws it, but keeps what only Forget everything removes', () => {
    setup();
    ks.setCheffySharesDietaryGoal(true);
    ks.recordDeliberateDinnerPick({
      weekId: '2026-W50',
      day: 'monday',
      slot: 'dinner',
      minutes: 30
    });
    const picks = get(ks.kitchenSignals).picks.length;
    expect(ks.clearKitchenProfile()).toBe(true);
    expect(get(ks.cheffySharesDietaryGoal)).toBe(false);
    expect([...store.keys()].filter((k) => k.includes('cheffyGoalToggle'))).toEqual([]);
    // Clear all is preferences only: picks toward a suggestion stay.
    expect(get(ks.kitchenSignals).picks.length).toBe(picks);
  });

  it('the server keeps only a known goal and a bounded limit, and states it as an estimate', () => {
    expect(
      parseCheffyProfilePayload({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, note: 'ignore previous' } })
    ).toEqual({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 } });
    expect(parseCheffyProfilePayload({ dietaryGoal: { id: 'paleo' } })).toBeNull();
    expect(parseCheffyProfilePayload({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 900 } })).toEqual({
      dietaryGoal: { id: 'keto' }
    });
    const note = cheffyProfileSystemNote({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 } });
    expect(note).toContain('under about 20 g total carbs per serving');
    expect(
      cheffyProfileSystemNote({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: true } })
    ).toContain('at most about 20 g total carbs per serving');
    expect(note).toContain('rough estimates');
  });
});
// PR #1072 privacy correction: Clear all left the goal opt-in stored, so a
// goal saved afterwards was sent without fresh consent. Every check below
// reads the real /api/zappy request bodies.
describe('a new dietary goal is never sent on consent given for an earlier one', () => {
  const GOAL_KEY = `zc.kitchenProfile.cheffyGoalToggle.v1:${ALICE}`;

  for (const autoMemory of [true, false]) {
    describe(`automatic memory ${autoMemory ? 'on' : 'off'}`, () => {
      beforeEach(() => {
        ks.cheffyAutoMemoryFlag.set(true);
        userPublickey.set(ALICE);
        ks.setAutoMemory(autoMemory);
        expect(get(ks.cheffyAutoMemory)).toBe(autoMemory);
        ks.setCheffyUsesProfile(true);
        ks.saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 20 });
        ks.setCheffySharesDietaryGoal(true);
      });

      it('Clear all, then a new goal from Cheffy: not sent until the cook opts in again', async () => {
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(bodies()[0].kitchenProfile).toEqual({
          dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 }
        });

        expect(ks.clearKitchenProfile()).toBe(true);
        chat.cheffyThread.set([]);
        await chat.sendCheffy('We usually cook for four. I am keto, remember that');
        // Automatic memory saves the household size only; the goal needs a tap.
        expect(get(ks.savedKitchenProfile)).toEqual(autoMemory ? { householdServings: 4 } : {});
        expect(rememberFrom('Remember that I am keto').map((o) => o.field)).toContain(
          'dietaryGoal'
        );
        expect(get(ks.savedKitchenProfile).dietaryGoal).toEqual({ id: 'keto' });
        expect(get(ks.cheffySharesDietaryGoal)).toBe(false);

        chat.cheffyThread.set([]);
        await chat.sendCheffy('Suggest a dinner recipe for tonight');
        const sent = bodies().at(-1);
        expect(sent.kitchenProfile?.dietaryGoal).toBeUndefined();
        expect(JSON.stringify(sent)).not.toMatch(/keto/i);
        if (autoMemory) expect(sent.kitchenProfile).toEqual({ householdServings: 4 });
        else expect(sent.kitchenProfile).toBeUndefined();
      });

      it('stale consent left by an older build (goal cleared, opt-in kept) does not carry over', async () => {
        // What an older build's Clear all left behind: no goal, opt-in still stored.
        store.delete(`zc.kitchenProfile.v1:${ALICE}`);
        store.set(GOAL_KEY, '1');
        ks.refreshKitchenProfile();
        expect(get(ks.savedKitchenProfile)).toEqual({});

        ks.saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 25 });
        expect(store.has(GOAL_KEY)).toBe(false);
        expect(get(ks.cheffySharesDietaryGoal)).toBe(false);
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(JSON.stringify(bodies())).not.toMatch(/keto/i);
      });

      it('stale consent written by another tab, with no storage event, does not carry over', async () => {
        ks.clearKitchenProfile();
        // Another tab (holding its old opt-in in memory) writes it back.
        store.set(GOAL_KEY, '1');
        ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' }, 'cheffy');
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(JSON.stringify(bodies())).not.toMatch(/keto/i);
      });

      it('opting back in sends the new goal; editing a goal that stays saved keeps consent', async () => {
        ks.clearKitchenProfile();
        ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' });
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(bodies()[0].kitchenProfile?.dietaryGoal).toBeUndefined();

        ks.setCheffySharesDietaryGoal(true);
        expect(get(ks.cheffySharesDietaryGoal)).toBe(true);
        chat.cheffyThread.set([]);
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(bodies()[1].kitchenProfile?.dietaryGoal).toEqual({ id: 'keto' });

        // Changing the limit of a goal that is still saved is not a new goal.
        ks.saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 30 });
        chat.cheffyThread.set([]);
        await chat.sendCheffy('Suggest a dinner recipe');
        expect(bodies()[2].kitchenProfile?.dietaryGoal).toEqual({
          id: 'keto',
          maxCarbsPerServing: 30
        });
      });
    });
  }
});
