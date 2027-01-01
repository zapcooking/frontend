/**
 * Cooking preferences beta, end to end on the client (synthetic accounts,
 * mocked signer and provider): save → used by Cheffy, the planner and
 * Nourish → one-off override → clear → account switch / sign-out → flag off.
 * Cheffy request bodies are captured from the real chat store.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import { readFileSync } from 'node:fs';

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

// Node has no localStorage: a synthetic, inspectable one.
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
const { plannerDefaultsFromProfile } = await import('$lib/kitchenProfile/planner');
const { buildCheffyProfilePayload, cheffyProfileApplicability, earlierRequests } = await import(
  '$lib/kitchenProfile/cheffy'
);
const { householdMacrosView } = await import('$lib/kitchenProfile/nourish');

const ALICE = 'a1'.repeat(32);
const BOB = 'b2'.repeat(32);

const macros = {
  perServing: { kcal: 500, protein_g: 25, carbs_g: 50, fat_g: 20 },
  servingsUsed: 4,
  servingsParsed: true,
  confidence: 'estimate' as const,
  method: 'llm-per100g-v1' as const
};

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

/** Send one Cheffy message through the real store; return the parsed request body. */
async function sendAndCapture(text: string, mode: 'chat' | 'hungry' = 'chat') {
  fetchMock.mockClear();
  chat.cheffyThread.set([]);
  chat.cheffyLoading.set(false);
  await chat.sendCheffy(text, mode);
  const call = fetchMock.mock.calls.find((c: unknown[]) => c[0] === '/api/zappy');
  expect(call, 'request was sent').toBeTruthy();
  return JSON.parse((call![1] as RequestInit).body as string);
}

beforeEach(() => {
  store.clear();
  ks.kitchenProfileFlag.set(true);
  userPublickey.set('');
  chat.cheffyExperienceMode.set(false);
  fetchMock.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, output: 'Synthetic Cheffy reply' })
  });
});

describe('cooking preferences across Cheffy, planner and Nourish', () => {
  it('save → use in all three → one-off override → clear', async () => {
    userPublickey.set(ALICE);
    expect(ks.saveKitchenProfileField('householdServings', 3)).toBe(true);
    expect(ks.saveKitchenProfileField('weeknightMaxMinutes', 25)).toBe(true);
    expect(ks.saveKitchenProfileField('pantryFirst', true)).toBe(true);
    // Stored on this device under Alice's own key only.
    expect([...store.keys()].filter((k) => k.startsWith('zc.kitchenProfile.v1:'))).toEqual([
      `zc.kitchenProfile.v1:${ALICE}`
    ]);

    // Planner: prefilled controls.
    expect(plannerDefaultsFromProfile(get(ks.activeKitchenProfile))).toEqual({
      servings: '3',
      maxMinutes: '25',
      pantryFirst: true
    });
    // Nourish: household view of the existing estimate.
    expect(
      householdMacrosView(macros, get(ks.activeKitchenProfile).householdServings)?.totals.kcal
    ).toBe(1500);

    // Cheffy: toggle off by default → no preferences in the body.
    expect(get(ks.cheffyUsesProfile)).toBe(false);
    let body = await sendAndCapture('What should I make for dinner tonight?');
    expect(body).not.toHaveProperty('kitchenProfile');

    // Toggle on → exactly the relevant fields, no pantry inventory.
    ks.setCheffyUsesProfile(true);
    body = await sendAndCapture('What should I make for dinner tonight?');
    expect(body.kitchenProfile).toEqual({
      householdServings: 3,
      weeknightMaxMinutes: 25,
      pantryFirst: true
    });
    expect(Object.keys(body).sort()).toEqual(['kitchenProfile', 'messages', 'mode', 'prompt']);

    // Not relevant → nothing sent.
    body = await sendAndCapture('Why is my sourdough so sour?');
    expect(body).not.toHaveProperty('kitchenProfile');

    // One-off override: the message's servings and time win.
    body = await sendAndCapture('Dinner for 8 people, I have 2 hours');
    expect(body.kitchenProfile).toEqual({ pantryFirst: true });

    // Clear one field, then everything.
    ks.clearKitchenProfileFieldValue('pantryFirst');
    body = await sendAndCapture('dinner tonight?');
    expect(body.kitchenProfile).toEqual({ householdServings: 3, weeknightMaxMinutes: 25 });
    ks.clearKitchenProfile();
    expect(store.has(`zc.kitchenProfile.v1:${ALICE}`)).toBe(false);
    body = await sendAndCapture('dinner tonight?');
    expect(body).not.toHaveProperty('kitchenProfile');
    expect(plannerDefaultsFromProfile(get(ks.activeKitchenProfile))).toEqual({
      servings: '',
      maxMinutes: '',
      pantryFirst: false
    });
  });

  it('account switch and sign-out never expose the other account', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 5);
    ks.setCheffyUsesProfile(true);

    // Switch to Bob: the store flips synchronously, toggle is Bob's (off).
    userPublickey.set(BOB);
    expect(get(ks.savedKitchenProfile)).toEqual({});
    expect(get(ks.activeKitchenProfile)).toEqual({});
    expect(get(ks.cheffyUsesProfile)).toBe(false);
    ks.setCheffyUsesProfile(true);
    let body = await sendAndCapture('dinner idea?');
    expect(body).not.toHaveProperty('kitchenProfile');

    // Bob saves his own; Alice's entry is untouched.
    ks.saveKitchenProfileField('weeknightMaxMinutes', 40);
    body = await sendAndCapture('dinner idea?');
    expect(body.kitchenProfile).toEqual({ weeknightMaxMinutes: 40 });

    // Sign out: nothing is readable or writable.
    userPublickey.set('');
    expect(get(ks.activeKitchenProfile)).toEqual({});
    expect(ks.saveKitchenProfileField('householdServings', 2)).toBe(false);

    // Alice back: her profile and toggle, not Bob's.
    userPublickey.set(ALICE);
    expect(get(ks.savedKitchenProfile)).toEqual({ householdServings: 5 });
    expect(get(ks.cheffyUsesProfile)).toBe(true);
  });

  it('flag off: features read an empty profile and Cheffy bodies are unchanged', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 3);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 25);
    ks.setCheffyUsesProfile(true);

    ks.kitchenProfileFlag.set(false);
    expect(get(ks.activeKitchenProfile)).toEqual({});
    expect(get(ks.cheffyUsesProfile)).toBe(false);
    expect(plannerDefaultsFromProfile(get(ks.activeKitchenProfile))).toEqual({
      servings: '',
      maxMinutes: '',
      pantryFirst: false
    });
    expect(householdMacrosView(macros, get(ks.activeKitchenProfile).householdServings)).toBeNull();
    const body = await sendAndCapture('What should I make for dinner tonight?');
    expect(Object.keys(body).sort()).toEqual(['messages', 'mode', 'prompt']);
  });

  it('Surprise Me sends servings and pantry-first only', async () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 2);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 20);
    ks.saveKitchenProfileField('pantryFirst', true);
    ks.setCheffyUsesProfile(true);
    const body = await sendAndCapture('', 'hungry');
    expect(body.kitchenProfile).toEqual({ householdServings: 2, pantryFirst: true });
  });

  it('cheffyProfileForRequest forwards hasRecipeServings so saved householdServings is omitted while a recipe shows servings', () => {
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', 3);
    ks.saveKitchenProfileField('weeknightMaxMinutes', 25);
    ks.saveKitchenProfileField('pantryFirst', true);
    ks.setCheffyUsesProfile(true);

    expect(
      ks.cheffyProfileForRequest('Make this dinner recipe faster', 'chat', [], {
        hasRecipeServings: true
      })
    ).toEqual({
      weeknightMaxMinutes: 25,
      pantryFirst: true
    });
    expect(
      ks.cheffyProfileForRequest('Make this dinner recipe faster', 'chat', [], {
        hasRecipeServings: false
      })
    ).toEqual({
      householdServings: 3,
      weeknightMaxMinutes: 25,
      pantryFirst: true
    });

    // When only householdServings is saved, hasRecipeServings drops the payload completely.
    ks.clearKitchenProfileFieldValue('weeknightMaxMinutes');
    ks.clearKitchenProfileFieldValue('pantryFirst');
    expect(
      ks.cheffyProfileForRequest('Make this dinner recipe faster', 'chat', [], {
        hasRecipeServings: true
      })
    ).toBeUndefined();
  });
});

describe('the line under the message box and the request', () => {
  const MILK = { from: 'milk', to: 'oat milk' };
  const SAVED = { householdServings: 4 };
  const PANCAKES = 'Give me a pancake recipe';
  /** What CheffyProfileControl lists for the next message. */
  const line = (prompt: string) => {
    const a = cheffyProfileApplicability(get(ks.activeKitchenProfile), {
      prompt,
      mode: 'chat',
      earlierMessages: earlierRequests(get(chat.cheffyThread))
    });
    return buildCheffyProfilePayload(get(ks.activeKitchenProfile), a.applies, a.swaps);
  };
  const lastBody = () =>
    JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string);

  beforeEach(() => {
    ks.usualSwapsFlag.set(true);
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('householdServings', SAVED.householdServings);
    ks.saveUsualSwap(MILK);
    ks.setCheffyUsesProfile(true);
    chat.cheffyThread.set([]);
    chat.cheffyLoading.set(false);
  });

  it('agree after each message, including one answered on the device', async () => {
    const expected = line(PANCAKES);
    expect(expected).toEqual({ ...SAVED, swaps: [MILK] });
    await chat.sendCheffy(PANCAKES);
    expect(lastBody().kitchenProfile).toEqual(expected);

    // Answered with a plan draft: never sent, but the cook still said it.
    const calls = fetchMock.mock.calls.length;
    await chat.sendCheffy('Keto dinners this week for 6, no swaps');
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(line(PANCAKES)).toBeUndefined();
    await chat.sendCheffy(PANCAKES);
    expect(lastBody()).not.toHaveProperty('kitchenProfile');
    expect(JSON.stringify(lastBody().messages)).not.toContain('Keto');
  });

  it('a retry sends what the first try did', async () => {
    await chat.sendCheffy('A waffle recipe, no swaps');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ ok: false }) });
    await chat.sendCheffy(PANCAKES);
    const first = lastBody().kitchenProfile;
    expect(first).toEqual(SAVED);
    await chat.retryCheffy();
    expect(lastBody().kitchenProfile).toEqual(first);
  });

  it('the /cheffy page takes both from the same list', () => {
    const page = readFileSync('src/routes/cheffy/+page.svelte', 'utf8');
    expect(page).toContain('$: earlierUserMessages = earlierRequests(thread);');
    expect(page).toContain('const earlier = earlierRequests(thread);');
    expect(page).toContain('cheffyProfileForRequest(promptForApi, mode, earlier)');
  });
});

describe('earlierRequests', () => {
  const user = (content: string, localOnly = false) => ({
    role: 'user',
    kind: 'text',
    content,
    localOnly
  });
  const reply = (kind: string) => ({ role: 'cheffy', kind, content: 'x' });

  it('skips replies, Find a dinner and Find a recipe; a retry skips only the message being retried', () => {
    const thread = [
      user('one'),
      reply('text'),
      user('find', true),
      reply('keepers'),
      user('typed into Find a recipe', true),
      reply('finder'),
      user('two'),
      reply('text'),
      reply('finder'),
      user('draft', true),
      reply('plan-draft')
    ];
    expect(earlierRequests(thread)).toEqual(['one', 'two', 'draft']);
    expect(earlierRequests(thread, true)).toEqual(['one', 'draft']);
  });

  it('a failed message still counts when a tapped Find a recipe answer follows it', () => {
    const thread = [user('no swaps'), reply('text'), user('failed'), reply('finder')];
    expect(earlierRequests(thread)).toEqual(['no swaps', 'failed']);
    expect(earlierRequests(thread, true)).toEqual(['no swaps']);
  });
});

describe('the carb limit the Nourish card compares with', () => {
  const KETO = { id: 'keto' as const, maxCarbsPerServing: 20 };
  beforeEach(() => {
    ks.nourishCarbLineFlag.set(true);
    userPublickey.set(ALICE);
    ks.saveKitchenProfileField('dietaryGoal', KETO);
  });

  it('needs its own switch and the cooking preferences flag', () => {
    expect(get(ks.nourishCarbGoal)).toEqual(KETO);
    ks.nourishCarbLineFlag.set(false);
    expect(get(ks.nourishCarbGoal)).toBeNull();
    ks.nourishCarbLineFlag.set(true);
    ks.kitchenProfileFlag.set(false);
    expect(get(ks.nourishCarbGoal)).toBeNull();
  });

  it("never shows another cook's limit, and none when signed out", () => {
    userPublickey.set(BOB);
    expect(get(ks.nourishCarbGoal)).toBeNull();
    userPublickey.set('');
    expect(get(ks.nourishCarbGoal)).toBeNull();
    userPublickey.set(ALICE);
    expect(get(ks.nourishCarbGoal)).toEqual(KETO);
  });

  it('is gone after Forget, Forget everything, or when the goal has no limit', () => {
    ks.saveKitchenProfileField('dietaryGoal', { id: 'keto' });
    expect(get(ks.nourishCarbGoal)).toBeNull();
    ks.saveKitchenProfileField('dietaryGoal', KETO);
    ks.clearKitchenProfileFieldValue('dietaryGoal');
    expect(get(ks.nourishCarbGoal)).toBeNull();
    ks.saveKitchenProfileField('dietaryGoal', KETO);
    ks.forgetKitchenMemory();
    expect(get(ks.nourishCarbGoal)).toBeNull();
  });
});
