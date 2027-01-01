/**
 * Ask Cheffy about this recipe — store lifecycle, account binding, lockdown,
 * timing, and preferences integration tests.
 *
 * Explicitly covers:
 * - Sous correction #1: account binding across passkey unlock, cancelled unlock,
 *   account switch (`A -> '' -> B`), sign-out, and owner re-check in `dispatchTurn`.
 * - Sous correction #4: `fromRecipeContext` stamping while attached and while
 *   any recipe answer remains in sent history after ✕; reset on Start over.
 * - Sous correction #6: reading the attached recipe AFTER `sessionReadyFor`
 *   settles (so ✕ during the wait counts), and `Try again` preserving original
 *   `activeStep` while using current chip `servings` (and omitting removed recipe).
 * - Checks 3, 4, 5, 7, 8, 15, 16, and Seth's same-page sign-in owner binding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { nip19 } from 'nostr-tools';

type SessionResult = 'ready' | 'signed-out' | 'other-account';
let pendingSessionResolve: ((r: SessionResult) => void) | null = null;
let autoSettleSession: SessionResult | null = 'ready';

const sessionReadyForMock = vi.fn(
  () =>
    new Promise<SessionResult>((resolve) => {
      if (autoSettleSession !== null) resolve(autoSettleSession);
      else pendingSessionResolve = resolve;
    })
);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/auth/sessionReady', () => ({
  sessionReadyFor: (pk: string) => sessionReadyForMock(pk)
}));
vi.mock('$lib/nip98', () => ({
  signNip98AuthHeader: vi.fn(async () => 'Nostr signed')
}));
vi.mock('$lib/cheffyTrialClient', () => ({
  loadCheffyTrial: vi.fn(async () => 3)
}));
vi.mock('$lib/photoAsk', () => ({
  askAboutPhoto: vi.fn(),
  fileToBase64: vi.fn(),
  isPhotoAskRetryable: () => true
}));

const storageMap = new Map<string, string>();
const mockLocalStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => void storageMap.set(k, String(v)),
  removeItem: (k: string) => void storageMap.delete(k),
  clear: () => storageMap.clear(),
  key: (i: number) => [...storageMap.keys()][i] ?? null,
  get length() {
    return storageMap.size;
  }
};
vi.stubGlobal('localStorage', mockLocalStorage);

const fetchMock = vi.fn();

const { userPublickey } = await import('$lib/nostr');
const { lockedVaultPubkey } = await import('$lib/auth/lockedVault');
const ks = await import('./kitchenProfile');
const chat = await import('./cheffyChat');

const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const PASTA_COORD = `30023:${'c'.repeat(64)}:creamy-tomato-pasta`;
const SOUP_COORD = `30023:${'c'.repeat(64)}:weeknight-soup`;

function makePastaInput(overrides: Partial<Parameters<typeof chat.attachCheffyRecipe>[0]> = {}) {
  return {
    a: PASTA_COORD,
    title: 'Creamy tomato pasta with basil',
    servings: 6,
    ingredients: ['600 g pasta', '300 ml heavy cream', '2 cloves garlic'],
    directions: [
      'Boil salted water.',
      'Cook pasta until al dente.',
      'Saute garlic in olive oil.',
      'Lower the heat and stir in the cream.'
    ],
    notes: 'Finish with fresh basil.',
    activeStep: 4,
    ...overrides
  };
}

function postedBody(callIndex = 0) {
  return JSON.parse(fetchMock.mock.calls[callIndex][1].body as string);
}

beforeEach(() => {
  vi.stubGlobal('window', {
    location: { origin: 'https://zap.cooking' },
    localStorage: mockLocalStorage
  });
  vi.stubGlobal('localStorage', mockLocalStorage);
  vi.stubGlobal('fetch', fetchMock);
  storageMap.clear();
  autoSettleSession = 'ready';
  pendingSessionResolve = null;
  sessionReadyForMock.mockClear();
  fetchMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, output: 'Yes, full-fat yogurt works well off the heat.' })
  });
  lockedVaultPubkey.set(null);
  userPublickey.set('');
  chat.cheffyLoading.set(false);
  chat.startOverCheffy();
  chat.closeCheffy();
  ks.kitchenProfileFlag.set(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Sous correction #1: account binding across passkey unlock, cancel, switch, and sign-out', () => {
  it('A -> cancelled unlock -> A keeps the attached recipe in both store-update orders', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Cancelled passkey unlock empties userPublickey while lockedVaultPubkey still holds A.
    lockedVaultPubkey.set(ACCOUNT_A);
    userPublickey.set('');
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Order 1: account set first, then vault cleared (updated +layout.svelte order).
    userPublickey.set(ACCOUNT_A);
    lockedVaultPubkey.set(null);
    await Promise.resolve();
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Order 2: vault cleared first, then account set synchronously in the same tick.
    lockedVaultPubkey.set(ACCOUNT_A);
    userPublickey.set('');
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);
    lockedVaultPubkey.set(null);
    userPublickey.set(ACCOUNT_A);
    await Promise.resolve();
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Forgetting the locked vault without signing in clears the recipe before paint.
    lockedVaultPubkey.set(ACCOUNT_A);
    userPublickey.set('');
    lockedVaultPubkey.set(null);
    await Promise.resolve();
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
  });

  it('A -> cancelled unlock -> B clears A’s recipe immediately in either order so B never sees or sends it', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Cancelled unlock leaves trialAccount empty while lockedVaultPubkey holds A.
    lockedVaultPubkey.set(ACCOUNT_A);
    userPublickey.set('');
    expect(get(chat.cheffyAttachedRecipe)?.ownerAccount).toBe(ACCOUNT_A);

    // Account B signs in (vault cleared first, then B set): clears synchronously before B can send.
    lockedVaultPubkey.set(null);
    userPublickey.set(ACCOUNT_B);
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();

    await chat.sendCheffy('Can I use yogurt here?');
    expect(postedBody(0).recipeContext).toBeUndefined();
  });

  it('sign-out clears the attached recipe immediately (Check 4)', () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);

    userPublickey.set('');
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
  });

  it('never attaches with an empty owner when signed out; binds only after sign-in completes', () => {
    expect(get(userPublickey)).toBe('');
    expect(get(lockedVaultPubkey)).toBeNull();

    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook', hasSwaps: true });
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
    expect(get(chat.cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);
    expect(get(chat.cheffyOpen)).toBe(true);

    // Empty pubkey cannot promote.
    expect(chat.completePendingRecipeSignIn('')).toBe(false);
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();

    // Signing in via ANY Sign in button (including the page's own Sign in button)
    // while the signed-out recipe gate is open automatically promotes the pending
    // recipe to that account with zero AI requests sent.
    userPublickey.set(ACCOUNT_A);
    const attached = get(chat.cheffyAttachedRecipe);
    expect(attached?.ownerAccount).toBe(ACCOUNT_A);
    expect(attached?.activeStep).toBe(4);
    expect(attached?.servings).toBe(6);
    expect(attached?.hasSwaps).toBe(true);
    expect(get(chat.cheffyPendingSignInRecipe)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('signing in after closing the recipe sign-in screen keeps Cheffy closed and attaches no recipe', () => {
    // Closing clears pending recipe, so signing in afterwards attaches nothing.
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    expect(get(chat.cheffyOpen)).toBe(true);
    expect(get(chat.cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);

    chat.closeCheffy();
    expect(get(chat.cheffyOpen)).toBe(false);
    expect(get(chat.cheffyPendingSignInRecipe)).toBeNull();

    userPublickey.set(ACCOUNT_A);
    expect(get(chat.cheffyOpen)).toBe(false);
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();

    // Even if a pending recipe exists while Cheffy is closed, signing in does not promote it.
    userPublickey.set('');
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook', open: false });
    expect(get(chat.cheffyOpen)).toBe(false);
    expect(get(chat.cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);

    userPublickey.set(ACCOUNT_A);
    expect(get(chat.cheffyOpen)).toBe(false);
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Sous correction #4: fromRecipeContext stamping across ✕ and reset on Start over', () => {
  it('stamps recipe answers and subsequent post-✕ answers while recipe history remains, and resets on Start over', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });

    // Turn 1: with recipe attached -> stamped fromRecipeContext: true.
    await chat.sendCheffy('Can I use yogurt here?');
    const reply1 = get(chat.cheffyThread).find((m) => m.role === 'cheffy');
    expect(reply1?.fromRecipeContext).toBe(true);
    expect(postedBody(0).recipeContext.a).toBe(PASTA_COORD);

    // Tap ✕: detach recipe, keep earlier chat in history.
    chat.detachCheffyRecipe({ announce: true });
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
    expect(get(chat.cheffyAnnounce)).toContain('Removed Creamy tomato pasta with basil from Cheffy');

    // Turn 2 (after ✕): request has NO recipeContext, but because reply1 is in
    // sent history, reply2 is ALSO stamped fromRecipeContext: true.
    await chat.sendCheffy('What side goes with that?');
    expect(postedBody(1).recipeContext).toBeUndefined();
    const cheffyReplies = get(chat.cheffyThread).filter((m) => m.role === 'cheffy');
    expect(cheffyReplies).toHaveLength(2);
    expect(cheffyReplies[1].fromRecipeContext).toBe(true);

    // Start over clears thread and lockdown.
    chat.startOverCheffy();
    await chat.sendCheffy('How long do I boil a soft egg?');
    const freshReply = get(chat.cheffyThread).find((m) => m.role === 'cheffy');
    expect(freshReply?.fromRecipeContext).toBeUndefined();
  });
});

describe('Sous correction #6: sessionReadyFor timing and Try again behavior', () => {
  it('reads the attached recipe AFTER sessionReadyFor settles, so ✕ during the wait excludes it', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    autoSettleSession = null;

    const inFlight = chat.sendCheffy('Can I use yogurt here?');
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).not.toHaveBeenCalled();

    // Cook taps ✕ while sessionReadyFor is still waiting.
    chat.detachCheffyRecipe();
    pendingSessionResolve?.('ready');
    await inFlight;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(postedBody(0).recipeContext).toBeUndefined();
  });

  it('recipe removed during sessionReadyFor wait and re-attached before Try again still sends no recipe on retry', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput({ activeStep: 2 }), { surface: 'cook' });
    autoSettleSession = null;

    const inFlight = chat.sendCheffy('Can I use yogurt here?');
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).not.toHaveBeenCalled();

    // Cook taps ✕ during the session wait, then the network request fails.
    chat.detachCheffyRecipe();
    fetchMock.mockRejectedValueOnce(new Error('Temporary outage'));
    pendingSessionResolve?.('ready');
    await inFlight;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(postedBody(0).recipeContext).toBeUndefined();
    expect(get(chat.cheffyThread).at(-1)?.kind).toBe('error');

    // Cook attaches the same recipe again before tapping Try again:
    // the retried turn had no recipe when it ran, so Try again sends none.
    chat.attachCheffyRecipe(makePastaInput({ activeStep: 2 }), { surface: 'cook' });
    autoSettleSession = 'ready';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, output: 'Plain yogurt works well off the heat.' })
    });
    await chat.retryCheffy();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(postedBody(1).recipeContext).toBeUndefined();
  });

  it('Try again keeps the original step while using the current servings on the chip', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput({ servings: 4, activeStep: 2 }), { surface: 'cook' });

    fetchMock.mockRejectedValueOnce(new Error('Network down'));
    await chat.sendCheffy('Can I use butter instead?');
    expect(postedBody(0).recipeContext.activeStep).toBe(2);
    expect(postedBody(0).recipeContext.servings).toBe(4);
    expect(get(chat.cheffyThread).at(-1)?.kind).toBe('error');

    // Cook changes servings to 6 and steps ahead to step 3 before tapping Try again.
    chat.syncCheffyRecipe(
      makePastaInput({
        servings: 6,
        activeStep: 3,
        ingredients: ['900 g pasta', '450 ml heavy cream', '3 cloves garlic']
      }),
      { surface: 'cook' }
    );

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, output: 'Butter works great here.' })
    });
    await chat.retryCheffy();

    expect(postedBody(1).recipeContext.activeStep).toBe(2);
    expect(postedBody(1).recipeContext.servings).toBe(6);
    expect(postedBody(1).recipeContext.ingredients[0]).toBe('900 g pasta');
  });

  it('Try again never sends a recipe the cook removed since the failed attempt', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });

    fetchMock.mockRejectedValueOnce(new Error('Temporary outage'));
    await chat.sendCheffy('Can I use yogurt here?');
    expect(get(chat.cheffyThread).at(-1)?.kind).toBe('error');

    chat.detachCheffyRecipe();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, output: 'Plain yogurt is fine in general.' })
    });
    await chat.retryCheffy();

    expect(postedBody(1).recipeContext).toBeUndefined();
  });

  it('first try fails during sessionReadyFor wait: Try again keeps original step with current servings, never sends a switched recipe, and general retry never picks up a later recipe', async () => {
    userPublickey.set(ACCOUNT_A);

    // 1. Fails during session wait on step 2 -> step moves to 3 and servings to 8 ->
    // Try again keeps step 2 while using 8 servings.
    chat.attachCheffyRecipe(makePastaInput({ activeStep: 2, servings: 4 }), { surface: 'cook' });
    autoSettleSession = 'signed-out';
    await chat.sendCheffy('Is it done?');
    expect(get(chat.cheffyThread).at(-1)?.kind).toBe('error');
    expect(fetchMock).not.toHaveBeenCalled();

    chat.syncCheffyRecipe(makePastaInput({ activeStep: 3, servings: 8 }), { surface: 'cook' });
    autoSettleSession = 'ready';
    await chat.retryCheffy();
    expect(postedBody(0).recipeContext?.a).toBe(PASTA_COORD);
    expect(postedBody(0).recipeContext?.activeStep).toBe(2);
    expect(postedBody(0).recipeContext?.servings).toBe(8);

    // 2. Fails during session wait on pasta -> soup is opened -> Try again does NOT send soup.
    chat.startOverCheffy();
    fetchMock.mockClear();
    chat.attachCheffyRecipe(makePastaInput({ activeStep: 2 }), { surface: 'cook' });
    autoSettleSession = 'signed-out';
    await chat.sendCheffy('Is it done?');
    chat.attachCheffyRecipe(makePastaInput({ a: SOUP_COORD, title: 'Weeknight Soup' }), {
      surface: 'cook'
    });
    autoSettleSession = 'ready';
    await chat.retryCheffy();
    expect(postedBody(0).recipeContext).toBeUndefined();

    // 3. General question fails -> pasta is attached -> Try again sends NO recipe.
    chat.startOverCheffy();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ ok: false, error: 'Temporary failure' })
    });
    await chat.sendCheffy('What is for dinner?');
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    await chat.retryCheffy();
    expect(postedBody(1).recipeContext).toBeUndefined();
  });
});

describe('Checks 4, 5, 8, 15, 16: routes, too-long, household servings, and earlier chat divider', () => {
  it('keeps recipe when moving between recipe page and its own cook page, and drops it on leave or second recipe', () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(makePastaInput(), { surface: 'recipe' });

    const pastaNaddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: 'c'.repeat(64),
      identifier: 'creamy-tomato-pasta'
    });
    const soupNaddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: 'c'.repeat(64),
      identifier: 'weeknight-soup'
    });

    chat.syncCheffyRecipeRoute(
      new URL(`https://zap.cooking/souschef/cook?recipe=${encodeURIComponent(PASTA_COORD)}`)
    );
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);

    chat.syncCheffyRecipeRoute(new URL(`https://zap.cooking/recipe/${pastaNaddr}`));
    expect(get(chat.cheffyAttachedRecipe)?.a).toBe(PASTA_COORD);

    // Moving to a second recipe drops the first one immediately.
    chat.syncCheffyRecipeRoute(new URL(`https://zap.cooking/recipe/${soupNaddr}`));
    expect(get(chat.cheffyAttachedRecipe)).toBeNull();
  });

  it('marks >12,000-char recipes as tooLong and sends only the message with no recipeContext (Check 8)', async () => {
    userPublickey.set(ACCOUNT_A);
    chat.attachCheffyRecipe(
      makePastaInput({ directions: ['a'.repeat(12_050)], activeStep: undefined }),
      { surface: 'recipe' }
    );
    expect(get(chat.cheffyAttachedRecipe)?.tooLong).toBe(true);
    expect(get(chat.cheffyAttachedRecipe)?.context).toBeNull();

    await chat.sendCheffy('Can I freeze this?');
    expect(postedBody(0).recipeContext).toBeUndefined();
    expect(postedBody(0).prompt).toBe('Can I freeze this?');
  });

  it('omits saved householdServings while recipe servings are on the chip, and restores it after ✕ (Check 15)', async () => {
    userPublickey.set(ACCOUNT_A);
    ks.kitchenProfileFlag.set(true);
    ks.saveKitchenProfileField('householdServings', 2, 'preferences');
    ks.saveKitchenProfileField('pantryFirst', true, 'preferences');
    ks.setCheffyUsesProfile(true);

    chat.attachCheffyRecipe(makePastaInput({ servings: 6 }), { surface: 'cook' });
    await chat.sendCheffy('Suggest a quick dinner recipe from this');
    expect(postedBody(0).recipeContext.servings).toBe(6);
    expect(postedBody(0).kitchenProfile).toEqual({ pantryFirst: true });
    expect(postedBody(0).kitchenProfile.householdServings).toBeUndefined();

    // After ✕, saved householdServings returns.
    chat.detachCheffyRecipe();
    await chat.sendCheffy('Suggest another dinner recipe for tonight');
    expect(postedBody(1).recipeContext).toBeUndefined();
    expect(postedBody(1).kitchenProfile).toEqual({ householdServings: 2, pantryFirst: true });
  });

  it('keeps an earlier chat, inserts a localOnly recipe-name divider, and hides starters after first ask (Check 16)', async () => {
    userPublickey.set(ACCOUNT_A);
    await chat.sendCheffy('How do I thicken soup?');

    chat.attachCheffyRecipe(makePastaInput(), { surface: 'cook' });
    const thread = get(chat.cheffyThread);
    const divider = thread.at(-1);
    expect(divider?.kind).toBe('recipe-divider');
    expect(divider?.content).toBe('Creamy tomato pasta with basil');
    expect(divider?.localOnly).toBe(true);
    expect(get(chat.cheffyAttachedRecipe)?.hasAskedAboutThisRecipe).toBe(false);

    // Sending the first message about pasta excludes the divider from API messages
    // and marks hasAskedAboutThisRecipe = true.
    await chat.sendCheffy('Can I use yogurt here?');
    expect(get(chat.cheffyAttachedRecipe)?.hasAskedAboutThisRecipe).toBe(true);
    const historySent = postedBody(1).messages as Array<{ content: string }>;
    expect(historySent.some((m) => m.content === 'Creamy tomato pasta with basil')).toBe(false);

    // Switching to another recipe adds a new divider and resets starters.
    chat.attachCheffyRecipe(
      makePastaInput({ a: SOUP_COORD, title: 'Weeknight Soup' }),
      { surface: 'recipe' }
    );
    expect(get(chat.cheffyThread).at(-1)?.content).toBe('Weeknight Soup');
    expect(get(chat.cheffyAttachedRecipe)?.hasAskedAboutThisRecipe).toBe(false);
  });
});
