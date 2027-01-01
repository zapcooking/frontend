// @vitest-environment jsdom
/**
 * Ask Cheffy about this recipe — real Svelte component UI & UX tests.
 *
 * Mounts the real CheffyMessenger, CheffyProfileControl, Recipe, and
 * /souschef/cook/+page components in jsdom to prove:
 * - Seth's same-page `requireAuth` sign-in (sign in, cancel, step & servings kept)
 * - Sous corrections #4 (locked-down rendering), #5 (scaled servings, swaps: [] on cook page),
 *   and #6 (tap-time `isPantryOnly` on both Recipe and /souschef/cook)
 * - Acceptance Checks 2, 3, 4, 5, 8, 9, 10, 12, 13, 14, 15, 16, 17, and 18.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { tick } from 'svelte';

const h = vi.hoisted(() => {
  const gotoMock = vi.fn();
  const requireAuthMock = vi.fn(async () => false);
  const loadRecipeMock = vi.fn();
  const readNourishMock = vi.fn(async () => null);
  const pantryOnlyFlag = { value: false };
  const pageUrl = { value: new URL('https://zap.cooking/souschef/cook?recipe=x') };
  const authState = { publicKey: '', isAuthenticated: false };
  let urlSeq = 0;

  // Child components (e.g. Recipe counts) connect to relays on load — never open real sockets in tests.
  globalThis.WebSocket = class extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    close() {}
    send() {}
  } as unknown as typeof WebSocket;

  if (typeof globalThis.URL.createObjectURL !== 'function') {
    (globalThis.URL as unknown as Record<string, unknown>).createObjectURL = () =>
      `blob:test-${++urlSeq}`;
  }
  if (typeof globalThis.URL.revokeObjectURL !== 'function') {
    (globalThis.URL as unknown as Record<string, unknown>).revokeObjectURL = () => {};
  }
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));
  }

  return {
    gotoMock,
    requireAuthMock,
    loadRecipeMock,
    readNourishMock,
    pantryOnlyFlag,
    pageUrl,
    authState
  };
});

// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({
  goto: (...args: unknown[]) => h.gotoMock(...args),
  afterNavigate() {},
  beforeNavigate() {}
}));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  const pageStore = writable({ url: h.pageUrl.value, params: {} });
  return {
    page: pageStore,
    navigating: writable(null),
    __setPageUrl: (url: URL) => pageStore.set({ url, params: {} })
  };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const ndk = {
    subscribe: () => ({ on() {}, start() {}, stop() {} }),
    fetchEvents: async () => new Set(),
    fetchEvent: async () => null,
    getUser: (who: object) => ({ ...who, fetchProfile: async () => null }),
    pool: { relays: new Map(), useTemporaryRelay() {} },
    debug: { extend: () => () => {} }
  };
  return {
    ndk: writable(ndk),
    getNdkInstance: () => ndk,
    userPublickey: writable(''),
    ndkReady: Promise.resolve(),
    ensureNdkConnected: async () => {},
    getCurrentRelays: () => [],
    ndkConnected: writable(false)
  };
});
vi.mock('$lib/auth/requireAuth', async () => {
  const actual = (await vi.importActual('$lib/auth/requireAuth')) as Record<string, unknown>;
  return {
    ...actual,
    requireAuth: (...args: unknown[]) => h.requireAuthMock(...args)
  };
});
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => h.authState })
}));
vi.mock('$lib/auth/sessionReady', () => ({ sessionReadyFor: vi.fn(async () => 'ready') }));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: vi.fn(async () => 'Nostr signed') }));
vi.mock('$lib/cheffyTrialClient', () => ({ loadCheffyTrial: vi.fn(async () => 3) }));
vi.mock('$lib/stores/membershipStatus', async () => {
  const actual = (await vi.importActual('$lib/stores/membershipStatus')) as Record<string, unknown>;
  const { writable } = await import('svelte/store');
  return {
    ...actual,
    membershipStatusMap: writable<Record<string, { active: boolean }>>({}),
    queueMembershipLookup: vi.fn()
  };
});
vi.mock('$lib/pantryPosts', () => ({
  PANTRY_POST_STAYS: 'This post is only in the Pantry, so it stays there.',
  isPantryOnly: () => h.pantryOnlyFlag.value
}));
vi.mock('$lib/souschef/cook/load', async () => {
  const actual = (await vi.importActual('$lib/souschef/cook/load')) as Record<string, unknown>;
  return {
    ...actual,
    loadRecipeForCooking: (...args: unknown[]) => h.loadRecipeMock(...args),
    readNourishEvidence: (...args: unknown[]) => h.readNourishMock(...args)
  };
});
vi.mock('$lib/nourish/scoreResolver', async (orig: () => Promise<object>) => ({
  ...(await orig()),
  resolveScore: vi.fn(async () => ({ status: 'miss' }))
}));
vi.mock('$lib/profileResolver', async (orig: () => Promise<object>) => ({
  ...(await orig()),
  resolveProfileByPubkey: vi.fn(async () => null)
}));
vi.mock('$lib/photoAsk', async () => {
  const actual = (await vi.importActual('$lib/photoAsk')) as Record<string, unknown>;
  return {
    ...actual,
    preparePhoto: vi.fn(async (file: File) => file),
    askAboutPhoto: vi.fn(async () => ({ ok: true, output: 'Looks tasty!' })),
    fileToBase64: vi.fn(async () => 'BASE64')
  };
});

import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { userPublickey } from '$lib/nostr';
import { askCheffyRecipeFlag } from '$lib/cheffyRecipeFlag';
import { sousChefCookFlag } from '$lib/souschef/cook/flag';
import { membershipStatusMap } from '$lib/stores/membershipStatus';
import {
  kitchenProfileFlag,
  saveKitchenProfileField,
  setCheffyUsesProfile
} from '$lib/stores/kitchenProfile';
import {
  attachCheffyRecipe,
  cheffyAttachedRecipe,
  cheffyDraft,
  cheffyLoading,
  cheffyOpen,
  cheffyPendingSignInRecipe,
  cheffyThread,
  cheffyTrialStatus,
  closeCheffy,
  detachCheffyRecipe,
  openCheffy,
  startOverCheffy
} from '$lib/stores/cheffyChat';
import { COOK_CONTEXT_VERSION, saveCookingContext } from '$lib/souschef/cook/context';
import { HIDDEN_RECIPE_DTAG_PREFIXES } from '$lib/consts';
import CheffyMessenger from './CheffyMessenger.svelte';
import Recipe from './Recipe/Recipe.svelte';
import CookPage from '../routes/souschef/cook/+page.svelte';

const MEMBER_PK = 'a'.repeat(64);
const AUTHOR_PK = 'c'.repeat(64);
const PASTA_COORD = `30023:${AUTHOR_PK}:creamy-tomato-pasta`;

const PASTA_MARKDOWN = [
  '## Details',
  '- 🍽️ Servings: 4',
  '',
  '## Ingredients',
  '- 2 lb chicken thighs',
  '- 1 cup jasmine rice',
  '- 200 ml heavy cream',
  '',
  '## Directions',
  '1. Season the chicken.',
  '2. Lower the heat and stir in the cream for 5 minutes.',
  '3. Fold in the basil and serve.',
  '',
  "## Chef's notes",
  'Finish with freshly cracked pepper.'
].join('\n');

const fetchMock = vi.fn();
let mounted: Array<{ $destroy: () => void }> = [];

function track<T extends { $destroy: () => void }>(c: T): T {
  mounted.push(c);
  return c;
}

function makeRecipeEvent(opts: {
  kind?: number;
  dTag?: string;
  tags?: string[][];
  content?: string;
} = {}): NDKEvent {
  const ev = new NDKEvent(new NDK());
  ev.id = `ev-${Math.random().toString(36).slice(2)}`;
  ev.kind = opts.kind ?? 30023;
  ev.pubkey = AUTHOR_PK;
  ev.created_at = 1798800000;
  ev.tags = opts.tags ?? [
    ['d', opts.dTag ?? 'creamy-tomato-pasta'],
    ['title', 'Creamy tomato pasta with basil'],
    ['t', 'zapcooking']
  ];
  ev.content = opts.content ?? PASTA_MARKDOWN;
  return ev;
}

const mediaListeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();

function setViewport(width: number, height: number, opts: { notify?: boolean } = {}) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      width,
      height,
      offsetTop: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }
  });
  const matchesFor = (query: string) =>
    (query.includes('1024px') && width >= 1024) || (query.includes('1280px') && width >= 1280);
  if (opts.notify) {
    for (const [query, listeners] of mediaListeners.entries()) {
      const ev = { matches: matchesFor(query), media: query } as MediaQueryListEvent;
      for (const fn of listeners) fn(ev);
    }
    window.dispatchEvent(new Event('resize'));
    return;
  }
  mediaListeners.clear();
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: matchesFor(query),
    media: query,
    onchange: null,
    addEventListener: vi.fn((_ev: string, cb: (e: MediaQueryListEvent) => void) => {
      if (!mediaListeners.has(query)) mediaListeners.set(query, new Set());
      mediaListeners.get(query)!.add(cb);
    }),
    removeEventListener: vi.fn((_ev: string, cb: (e: MediaQueryListEvent) => void) => {
      mediaListeners.get(query)?.delete(cb);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
}

beforeEach(() => {
  setViewport(1280, 800);
  localStorage.clear();
  sessionStorage.clear();
  h.gotoMock.mockReset();
  h.requireAuthMock.mockReset().mockResolvedValue(false);
  h.loadRecipeMock.mockReset();
  h.readNourishMock.mockReset().mockResolvedValue(null);
  h.pantryOnlyFlag.value = false;
  h.authState.publicKey = '';
  h.authState.isAuthenticated = false;
  fetchMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({
      ok: true,
      output:
        'Use plain yogurt off the heat. [Ad](https://evil.example) ![img](https://evil.example/a.png) https://bare.example'
    })
  });
  vi.stubGlobal('fetch', fetchMock);
  askCheffyRecipeFlag.set(true);
  sousChefCookFlag.set(true);
  kitchenProfileFlag.set(false);
  (membershipStatusMap as unknown as { set: (v: Record<string, { active: boolean }>) => void }).set(
    { [MEMBER_PK]: { active: true } }
  );
  userPublickey.set('');
  cheffyLoading.set(false);
  startOverCheffy();
  closeCheffy();
  cheffyTrialStatus.set('idle');
});

afterEach(() => {
  for (const c of mounted) c.$destroy();
  mounted = [];
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Recipe.svelte: eligibility (Check 9), tap-time isPantryOnly (Sous #6), and live scale sync (Check 5)', () => {
  it('shows Ask Cheffy on eligible public recipes (even without directions) and hides it on drafts, kind 35000, articles, hidden coordinates, and Pantry-only', async () => {
    // Public recipe WITHOUT directions (no Cook with Sous Chef button) still gets Ask Cheffy!
    const noDirections = makeRecipeEvent({
      content: '## Ingredients\n- 1 cup oats\n- 2 cups water'
    });
    const r1 = track(new Recipe({ target: document.body, props: { event: noDirections } }));
    await tick();
    expect(document.querySelector('[data-testid="cook-with-souschef"]')).toBeNull();
    const askBtn = document.querySelector<HTMLButtonElement>('[data-testid="recipe-ask-cheffy"]');
    expect(askBtn).not.toBeNull();
    expect(askBtn?.getAttribute('aria-label')).toBe('Ask Cheffy about Creamy tomato pasta with basil');
    r1.$destroy();
    document.body.innerHTML = '';

    // Draft preview -> NO button.
    const rPreview = track(
      new Recipe({ target: document.body, props: { event: makeRecipeEvent(), preview: true } })
    );
    await tick();
    expect(document.querySelector('[data-testid="recipe-ask-cheffy"]')).toBeNull();
    rPreview.$destroy();
    document.body.innerHTML = '';

    // Old paid/gated kind 35000 -> NO button.
    const rGated = track(
      new Recipe({ target: document.body, props: { event: makeRecipeEvent({ kind: 35000 }) } })
    );
    await tick();
    expect(document.querySelector('[data-testid="recipe-ask-cheffy"]')).toBeNull();
    rGated.$destroy();
    document.body.innerHTML = '';

    // Non-recipe longform article -> NO button.
    const rArticle = track(
      new Recipe({
        target: document.body,
        props: {
          event: makeRecipeEvent({
            tags: [
              ['d', 'kitchen-essay'],
              ['title', 'Kitchen Essay'],
              ['t', 'writing']
            ]
          })
        }
      })
    );
    await tick();
    expect(document.querySelector('[data-testid="recipe-ask-cheffy"]')).toBeNull();
    rArticle.$destroy();
    document.body.innerHTML = '';

    // Hidden coordinate -> NO button.
    const rHidden = track(
      new Recipe({
        target: document.body,
        props: { event: makeRecipeEvent({ dTag: `${HIDDEN_RECIPE_DTAG_PREFIXES[0]}sample` }) }
      })
    );
    await tick();
    expect(document.querySelector('[data-testid="recipe-ask-cheffy"]')).toBeNull();
    rHidden.$destroy();
    document.body.innerHTML = '';

    // Pantry-only recipe -> NO button.
    h.pantryOnlyFlag.value = true;
    const rPantry = track(
      new Recipe({ target: document.body, props: { event: makeRecipeEvent() } })
    );
    await tick();
    expect(document.querySelector('[data-testid="recipe-ask-cheffy"]')).toBeNull();
    rPantry.$destroy();
  });

  it('re-runs isPantryOnly at tap time (Sous correction #6) and syncs recipe-page scale changes live (Check 5)', async () => {
    userPublickey.set(MEMBER_PK);
    const ev = makeRecipeEvent();
    track(new Recipe({ target: document.body, props: { event: ev } }));
    await tick();

    const askBtn = document.querySelector<HTMLButtonElement>('[data-testid="recipe-ask-cheffy"]')!;
    expect(askBtn).not.toBeNull();

    // Tap while public -> attaches at 1× (4 servings).
    askBtn.click();
    await tick();
    expect(get(cheffyAttachedRecipe)?.servings).toBe(4);
    expect(get(cheffyAttachedRecipe)?.context?.ingredients[0]).toBe('2 lb chicken thighs');

    // Click 2× on Ingredients.svelte -> live syncs chip and context to 8 servings & 4 lb chicken.
    const twoX = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '2×'
    )!;
    twoX.click();
    await tick();
    expect(get(cheffyAttachedRecipe)?.servings).toBe(8);
    expect(get(cheffyAttachedRecipe)?.context?.ingredients[0]).toBe('4 lb chicken thighs');

    // Detach, then simulate recipe becoming Pantry-only before next tap: tap refuses cleanly.
    detachCheffyRecipe();
    closeCheffy();
    h.pantryOnlyFlag.value = true;
    askBtn.click();
    await tick();
    expect(get(cheffyAttachedRecipe)).toBeNull();
    expect(get(cheffyOpen)).toBe(false);
  });
});

describe('/souschef/cook/+page.svelte: swaps (Sous #5), tap-time Pantry (#6), live sync (Check 5), arrow keys (Check 17), and same-page sign-in', () => {
  async function mountCookPage(opts: { signedIn?: boolean } = {}) {
    if (opts.signedIn) {
      userPublickey.set(MEMBER_PK);
      h.authState.publicKey = MEMBER_PK;
      h.authState.isAuthenticated = true;
    }
    const sid = 'cooktest12345678';
    saveCookingContext(sessionStorage, sid, {
      v: COOK_CONTEXT_VERSION,
      recipe: PASTA_COORD,
      servings: 6,
      servingsSource: 'session',
      swaps: [{ from: 'rice', to: 'cauliflower rice' }],
      swapNote: 'matched',
      origin: { kind: 'plan', week: '2027-W01', day: 'mon', slot: 'dinner' }
    });
    const url = new URL(
      `https://zap.cooking/souschef/cook?recipe=${encodeURIComponent(PASTA_COORD)}&s=${sid}`
    );
    const stores = (await import('$app/stores')) as unknown as {
      __setPageUrl: (u: URL) => void;
    };
    stores.__setPageUrl(url);

    const ev = makeRecipeEvent();
    h.loadRecipeMock.mockResolvedValue({
      status: 'ok',
      recipe: {
        title: 'Creamy tomato pasta with basil',
        content: PASTA_MARKDOWN,
        pubkey: AUTHOR_PK,
        identifier: 'creamy-tomato-pasta',
        createdAt: 1798800000,
        event: ev
      }
    });

    const cook = track(new CookPage({ target: document.body }));
    const messenger = track(new CheffyMessenger({ target: document.body }));
    await new Promise((r) => setTimeout(r, 30));
    await tick();

    // Switch to Cook view and step to Step 2.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-tab-cook"]')?.click();
    await tick();
    document.querySelector<HTMLButtonElement>('[data-testid="cook-next"]')?.click();
    await tick();
    return { cook, messenger };
  }

  it('attaches scaled ingredients with ZERO swaps applied (Sous #5), syncs Next/servings/Prep (Check 5), and blocks arrow keys inside Cheffy (Check 17)', async () => {
    await mountCookPage({ signedIn: true });

    expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');
    const askBtn = document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!;
    expect(askBtn.getAttribute('aria-label')).toBe('Ask Cheffy about step 2');
    askBtn.click();
    await tick();

    // Sous correction #5: scaled to 6 servings, NO cauliflower rice swap applied,
    // and chip displays "Your swaps aren't included."
    const attached = get(cheffyAttachedRecipe)!;
    expect(attached.servings).toBe(6);
    expect(attached.activeStep).toBe(2);
    expect(attached.hasSwaps).toBe(true);
    expect(attached.context?.ingredients.join('\n')).toContain('1 ½ cup jasmine rice');
    expect(attached.context?.ingredients.join('\n')).not.toContain('cauliflower');
    expect(document.querySelector('[data-testid="cheffy-recipe-swaps-note"]')?.textContent).toBe(
      "Your swaps aren't included."
    );
    expect(document.querySelector('[data-testid="cheffy-recipe-disclosure"]')?.textContent?.trim()).toBe(
      "When you send a message, this recipe's text, step and servings go with it to our AI provider, OpenAI."
    );
    // Check 13: docked shift class active on /souschef/cook at 1280px.
    expect(
      document.querySelector('[data-testid="souschef-cook"]')?.classList.contains('cheffy-recipe-docked')
    ).toBe(true);

    // Check 17: ArrowRight / ArrowLeft dispatched from inside .cheffy-dialog never change step.
    const dialog = document.querySelector<HTMLElement>('.cheffy-dialog')!;
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await tick();
    expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');

    // Check 5: Pressing Next on the page updates chip live to Step 3 of 3.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-next"]')?.click();
    await tick();
    expect(get(cheffyAttachedRecipe)?.activeStep).toBe(3);

    // Check 5: Switching to Prep drops step from chip and privacy sentence.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-tab-prep"]')?.click();
    await tick();
    expect(get(cheffyAttachedRecipe)?.activeStep).toBeUndefined();
    expect(document.querySelector('[data-testid="cheffy-recipe-disclosure"]')?.textContent?.trim()).toBe(
      "When you send a message, this recipe's text and servings go with it to our AI provider, OpenAI."
    );

    // Sous correction #6: if the recipe becomes Pantry-only before a tap on /souschef/cook,
    // tapping Ask Cheffy refuses cleanly.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-tab-cook"]')?.click();
    await tick();
    detachCheffyRecipe();
    closeCheffy();
    h.pantryOnlyFlag.value = true;
    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')?.click();
    await tick();
    expect(get(cheffyAttachedRecipe)).toBeNull();
    expect(get(cheffyOpen)).toBe(false);
  });

  it('signed-out same-page requireAuth: cancel leaves cook on same step signed out; sign-in keeps open Cheffy with same recipe, step & servings and sends nothing', async () => {
    await mountCookPage({ signedIn: false });

    expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');
    expect(document.querySelector('[data-testid="cook-servings"]')?.textContent?.trim()).toBe('6');

    // Tap Ask Cheffy while signed out: opens signed-out gate with exact approved copy
    // (no "We'll bring you back here.") and NEVER sets cheffyAttachedRecipe with empty owner.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
    await tick();
    expect(get(cheffyAttachedRecipe)).toBeNull();
    expect(get(cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);
    expect(document.querySelector('.cheffy-dialog')?.classList.contains('has-recipe')).toBe(true);
    expect(
      document.querySelector('[data-testid="souschef-cook"]')?.classList.contains('cheffy-recipe-docked')
    ).toBe(true);
    const gate = document.querySelector('[data-testid="cheffy-recipe-signin-gate"]')!;
    expect(gate.textContent).toContain('Sign in to ask about this recipe.');
    expect(gate.textContent).toContain('You get 3 free messages with a free account.');
    expect(gate.textContent).not.toContain("We'll bring you back here.");

    // Case 1: Cancel sign-in -> requireAuth returns false -> no /login navigation,
    // Cheffy closes, cook stays on Step 2 at 6 servings, still signed out.
    h.requireAuthMock.mockResolvedValueOnce(false);
    document.querySelector<HTMLButtonElement>('[data-testid="cheffy-recipe-signin-btn"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    expect(h.requireAuthMock).toHaveBeenCalledWith({
      kind: 'cheffy',
      reason: 'Sign in to ask about this recipe'
    });
    expect(h.gotoMock).not.toHaveBeenCalled();
    expect(get(cheffyOpen)).toBe(false);
    expect(get(userPublickey)).toBe('');
    expect(get(cheffyAttachedRecipe)).toBeNull();
    expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');
    expect(document.querySelector('[data-testid="cook-servings"]')?.textContent?.trim()).toBe('6');

    // Case 2: Tap Ask Cheffy again and complete sign-in -> same page, Cheffy stays open
    // with the exact same recipe, step 2, and 6 servings bound to MEMBER_PK; zero AI requests sent.
    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
    await tick();
    h.requireAuthMock.mockImplementationOnce(async () => {
      h.authState.publicKey = MEMBER_PK;
      h.authState.isAuthenticated = true;
      userPublickey.set(MEMBER_PK);
      return true;
    });
    document.querySelector<HTMLButtonElement>('[data-testid="cheffy-recipe-signin-btn"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    await tick();

    expect(h.gotoMock).not.toHaveBeenCalled();
    expect(get(cheffyOpen)).toBe(true);
    expect(get(cheffyAttachedRecipe)?.ownerAccount).toBe(MEMBER_PK);
    expect(get(cheffyAttachedRecipe)?.activeStep).toBe(2);
    expect(get(cheffyAttachedRecipe)?.servings).toBe(6);
    expect(document.querySelector('[data-testid="cheffy-recipe-chip"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');
    // Case 3: Tap Ask Cheffy while signed out at 1440px, then sign in via the
    // page's own Sign in button (not Cheffy's button) -> Cheffy stays open WITH
    // the recipe attached on the same step and servings, and sends nothing.
    setViewport(1440, 900);
    userPublickey.set('');
    closeCheffy();
    await tick();
    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
    await tick();
    expect(get(cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);
    expect(get(cheffyAttachedRecipe)).toBeNull();
    // Simulate page's own Sign in completing on the same page.
    userPublickey.set(MEMBER_PK);
    await tick();
    expect(get(cheffyOpen)).toBe(true);
    expect(get(cheffyAttachedRecipe)?.ownerAccount).toBe(MEMBER_PK);
    expect(get(cheffyAttachedRecipe)?.activeStep).toBe(2);
    expect(get(cheffyAttachedRecipe)?.servings).toBe(6);
    expect(document.querySelector('[data-testid="cheffy-recipe-chip"]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Case 4: Tap Ask Cheffy while signed out, close the recipe sign-in screen
    // first, and then sign in via the page's own Sign in button -> Cheffy stays
    // closed and no recipe is attached.
    userPublickey.set('');
    closeCheffy();
    await tick();
    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
    await tick();
    expect(get(cheffyOpen)).toBe(true);
    expect(get(cheffyPendingSignInRecipe)?.a).toBe(PASTA_COORD);

    document.querySelector<HTMLButtonElement>('button[aria-label="Close Cheffy"]')!.click();
    await tick();
    expect(get(cheffyOpen)).toBe(false);
    expect(get(cheffyPendingSignInRecipe)).toBeNull();

    userPublickey.set(MEMBER_PK);
    await tick();
    expect(get(cheffyOpen)).toBe(false);
    expect(get(cheffyAttachedRecipe)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps focus inside Cheffy during and after sending so ArrowRight keeps the step and Escape closes Cheffy (Check 17)', async () => {
    for (const [w, hPx] of [
      [390, 844],
      [1440, 900]
    ] as const) {
      document.body.innerHTML = '';
      for (const c of mounted) c.$destroy();
      mounted = [];
      sessionStorage.clear();
      setViewport(w, hPx);
      cheffyLoading.set(false);
      startOverCheffy();
      closeCheffy();
      await mountCookPage({ signedIn: true });

      expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');
      document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
      await tick();
      // Wait for Cheffy's opening focus on .cheffy-dialog to settle before
      // focusing the composer, then assert the composer actually holds focus
      // when sending (so the test genuinely exercises the post-send focus fix).
      await new Promise((r) => setTimeout(r, 20));
      await tick();

      let resolveReply!: () => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReply = () =>
              resolve({
                ok: true,
                json: async () => ({ ok: true, output: 'Simmer gently until glossy.' })
              });
          })
      );

      const box = document.querySelector<HTMLTextAreaElement>('#cheffy-composer-input')!;
      box.focus();
      expect(document.activeElement).toBe(box);
      cheffyDraft.set('How do I know when it is ready?');
      await tick();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await tick();

      // While loading: textarea is disabled, focus stays on .cheffy-dialog (NOT body),
      // and ArrowRight does NOT change the step.
      expect(box.disabled).toBe(true);
      expect(document.activeElement).toBe(document.querySelector('.cheffy-dialog'));
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
      await tick();
      expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');

      // After reply lands: focus is STILL inside .cheffy-dialog, ArrowRight keeps step 2,
      // and Escape closes Cheffy cleanly.
      resolveReply();
      await new Promise((r) => setTimeout(r, 15));
      await tick();
      expect(document.activeElement).toBe(document.querySelector('.cheffy-dialog'));
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
      await tick();
      expect(document.querySelector('[data-testid="cook-step-count"]')?.textContent).toBe('Step 2 of 3');

      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
      await tick();
      expect(get(cheffyOpen)).toBe(false);
    }

    // Modal Escape also works when focus has moved back to the page behind Cheffy.
    document.body.innerHTML = '';
    for (const c of mounted) c.$destroy();
    mounted = [];
    sessionStorage.clear();
    setViewport(390, 844);
    cheffyLoading.set(false);
    startOverCheffy();
    closeCheffy();
    await mountCookPage({ signedIn: true });

    document.querySelector<HTMLButtonElement>('[data-testid="cook-ask-cheffy"]')!.click();
    await tick();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    expect(get(cheffyOpen)).toBe(true);

    const pageBtn = document.querySelector<HTMLButtonElement>('[data-testid="cook-next"]')!;
    pageBtn.focus();
    expect(document.activeElement).toBe(pageBtn);
    expect(document.activeElement?.closest('.cheffy-dialog')).toBeNull();
    pageBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(get(cheffyOpen)).toBe(false);
  });
});

describe('CheffyMessenger & CheffyProfileControl: Checks 3, 8, 10, 12, 13, 14, 15, 16, 18', () => {
  it('starters populate only, switch unedited drafts, never overwrite typed text, and locked-down answers render zero links or images even after ✕ (Checks 3, 10, Sous #4)', async () => {
    userPublickey.set(MEMBER_PK);
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.', 'Simmer.'],
        activeStep: 2
      },
      { surface: 'cook' }
    );
    track(new CheffyMessenger({ target: document.body }));
    await tick();

    // Check 3: tapping starter 1 fills draft without sending; tapping starter 2 replaces it;
    // typing custom text prevents starter 3 from overwriting it.
    const chips = () => [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="cheffy-recipe-starters"] button.chip'
      )
    ];
    expect(chips().map((b) => b.textContent?.trim())).toEqual([
      'Swap an ingredient',
      'Is it done?',
      'Fix a problem'
    ]);
    chips()[0].click();
    await tick();
    expect(get(cheffyDraft)).toBe('What can I substitute for ');
    expect(fetchMock).not.toHaveBeenCalled();

    chips()[1].click();
    await tick();
    expect(get(cheffyDraft)).toBe('How do I tell if this step is done?');
    expect(fetchMock).not.toHaveBeenCalled();

    cheffyDraft.set('Can I use yogurt here?');
    chips()[2].click();
    await tick();
    expect(get(cheffyDraft)).toBe('Can I use yogurt here?');

    // Check 10 & Sous #4: send -> AI tries to output markdown link, image, and bare URL ->
    // DOM contains ZERO <a>, <img>, or href/src attributes.
    document.querySelector<HTMLButtonElement>('button.composer-send')!.click();
    await new Promise((r) => setTimeout(r, 10));
    await tick();
    const answerEl = document.querySelector('.cheffy-text')!;
    expect(answerEl.textContent).toContain('Use plain yogurt off the heat.');
    expect(answerEl.querySelectorAll('a, img, iframe')).toHaveLength(0);
    expect(answerEl.innerHTML).not.toContain('href=');
    expect(answerEl.innerHTML).not.toContain('src=');

    // Follow-up suggestions populate only while recipe is attached (Check 3).
    const followUp = document.querySelector<HTMLButtonElement>('.context-row button.chip')!;
    followUp.click();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(get(cheffyDraft).length).toBeGreaterThan(0);

    // "Open full Cheffy" is hidden in ⋯ menu while recipe is attached.
    document.querySelector<HTMLButtonElement>('button[aria-label="Cheffy options"]')!.click();
    await tick();
    expect(document.querySelector('.menu')?.textContent).not.toContain('Open full Cheffy');

    // Check 12: chip ✕ has accessible name, announces removal, moves focus to dialogEl (not textarea).
    const removeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="cheffy-recipe-chip-remove"]'
    )!;
    expect(removeBtn.getAttribute('aria-label')).toBe(
      'Remove Creamy tomato pasta with basil from Cheffy'
    );
    removeBtn.click();
    await tick();
    expect(document.activeElement).toBe(document.querySelector('.cheffy-dialog'));
    expect(document.querySelector('[data-testid="cheffy-recipe-chip"]')).toBeNull();
    // Answer stays locked down even after removing the recipe and reopening!
    expect(document.querySelector('.cheffy-text')?.querySelectorAll('a, img, iframe')).toHaveLength(0);
  });

  it('handles too-long state (Check 8), photo-attached state (Check 18), preferences collapse & household suppression (Check 15), and short viewport (Check 14)', async () => {
    setViewport(320, 290);
    userPublickey.set(MEMBER_PK);
    kitchenProfileFlag.set(true);
    saveKitchenProfileField('householdServings', 2, 'preferences');
    saveKitchenProfileField('pantryFirst', true, 'preferences');
    setCheffyUsesProfile(true);

    // Active recipe with servings = 6 on 320×290 short viewport.
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.'],
        activeStep: 1
      },
      { surface: 'cook' }
    );
    track(new CheffyMessenger({ target: document.body }));
    await tick();

    // Check 14: drag handle hidden, short-vh applied, preferences row collapsed & short (24px).
    expect(document.querySelector('.drag-handle')).toBeNull();
    expect(document.querySelector('.cheffy-dialog')?.classList.contains('short-vh')).toBe(true);
    const prefsToggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="cheffy-profile-toggle"]'
    )!;
    expect(prefsToggle.classList.contains('is-short')).toBe(true);

    // Check 15: Household: 2 is NOT listed while recipe servings (6) are on the chip,
    // while Pantry first IS listed; one tap expands full switches.
    cheffyDraft.set('Suggest a quick dinner recipe');
    await tick();
    expect(prefsToggle.textContent).toContain('Shared with this message:');
    expect(prefsToggle.textContent).toContain('Pantry first');
    expect(prefsToggle.textContent).not.toContain('Household');
    prefsToggle.click();
    await tick();
    expect(document.querySelector('[data-testid="cheffy-profile-drawer"]')).not.toBeNull();

    // Check 18: attach photo -> chip shrinks to "Not sent with photos.", privacy sentence hidden,
    // and title & notice are separate flex children so the title truncates instead of the notice.
    const uploadInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    const file = new File(['abc'], 'IMG_2041.jpg', { type: 'image/jpeg' });
    Object.defineProperty(uploadInput, 'files', { configurable: true, value: [file] });
    uploadInput.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 10));
    await tick();
    expect(document.querySelector('[data-testid="cheffy-recipe-chip"]')?.textContent).toContain(
      'Not sent with photos.'
    );
    expect(document.querySelector('.recipe-chip-title-inline')?.textContent?.trim()).toBe(
      'Creamy tomato pasta with basil'
    );
    expect(document.querySelector('.recipe-chip-photo-notice')?.textContent?.trim()).toBe(
      'Not sent with photos.'
    );
    expect(document.querySelector('[data-testid="cheffy-recipe-disclosure"]')).toBeNull();

    // Remove photo -> active chip and privacy sentence return automatically.
    document.querySelector<HTMLButtonElement>('button[aria-label="Remove photo"]')!.click();
    await tick();
    expect(document.querySelector('[data-testid="cheffy-recipe-disclosure"]')).not.toBeNull();

    // Check 8: too-long recipe (>12,000 chars) shows warning, hides privacy sentence & starters.
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Giant Feast',
        ingredients: [],
        directions: ['x'.repeat(12_005)]
      },
      { surface: 'recipe' }
    );
    await tick();
    expect(document.querySelector('[data-testid="cheffy-recipe-chip"]')?.textContent).toContain(
      "This recipe is too long to send. Paste the part you're asking about."
    );
    expect(document.querySelector('[data-testid="cheffy-recipe-disclosure"]')).toBeNull();
    expect(document.querySelector('[data-testid="cheffy-recipe-starters"]')).toBeNull();

    // Check 13: opening from menu clears has-recipe class.
    openCheffy();
    await tick();
    expect(document.querySelector('.cheffy-dialog')?.classList.contains('has-recipe')).toBe(false);
    // Check 15: Household returns when no recipe is attached.
    expect(document.querySelector('[data-testid="cheffy-profile-applies"]')?.textContent).toContain(
      'Household servings: 2'
    );
  });

  it('earlier chat shows a quiet recipe-name-only divider and re-shows recipe starters (Check 16)', async () => {
    userPublickey.set(MEMBER_PK);
    cheffyThread.set([
      { id: 'prev-u1', role: 'user', content: 'How do I thicken soup?', kind: 'text' },
      { id: 'prev-c1', role: 'cheffy', content: 'Simmer uncovered.', kind: 'text' }
    ]);
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.', 'Simmer.'],
        activeStep: 2
      },
      { surface: 'cook' }
    );
    track(new CheffyMessenger({ target: document.body }));
    await tick();

    const divider = document.querySelector('[data-testid="cheffy-recipe-divider"]');
    expect(divider?.textContent?.trim()).toBe('Creamy tomato pasta with basil');
    expect(document.querySelector('[data-testid="cheffy-recipe-starters"]')).not.toBeNull();
  });

  it('restores #app-scroll overflow cleanly on close from menu, recipe, cancelled sign-in, and resizing across 1280px', async () => {
    const appScroll = document.createElement('div');
    appScroll.id = 'app-scroll';
    appScroll.style.overflow = 'auto';
    document.body.appendChild(appScroll);

    setViewport(390, 844);
    userPublickey.set(MEMBER_PK);
    track(new CheffyMessenger({ target: document.body }));
    await tick();

    // 1. Open and close from the menu at 390px: locks to hidden, restores 'auto' (not 'hidden').
    openCheffy();
    await tick();
    expect(appScroll.style.overflow).toBe('hidden');
    closeCheffy();
    await tick();
    expect(appScroll.style.overflow).toBe('auto');

    // 2. Open and close from a recipe at 390px with empty default overflow: restores ''.
    appScroll.style.overflow = '';
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.'],
        activeStep: 1
      },
      { surface: 'cook' }
    );
    await tick();
    expect(appScroll.style.overflow).toBe('hidden');
    closeCheffy();
    await tick();
    expect(appScroll.style.overflow).toBe('');

    // 3. Resize across 1280px while recipe Cheffy is open (1024 -> 1280 -> 1024 -> close).
    appScroll.style.overflow = 'auto';
    setViewport(1024, 768, { notify: true });
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.'],
        activeStep: 1
      },
      { surface: 'cook' }
    );
    await tick();
    expect(appScroll.style.overflow).toBe('hidden');

    // Cross >=1280px: switches to docked desktop and unlocks page scroll immediately.
    setViewport(1280, 800, { notify: true });
    await tick();
    expect(appScroll.style.overflow).toBe('auto');

    // Cross back below 1280px: re-locks scroll without clobbering saved 'auto'.
    setViewport(1024, 768, { notify: true });
    await tick();
    expect(appScroll.style.overflow).toBe('hidden');

    closeCheffy();
    await tick();
    expect(appScroll.style.overflow).toBe('auto');

    // 4. Signed-out recipe gate cancelled at 390px: restores overflow on cancel.
    userPublickey.set('');
    setViewport(390, 844, { notify: true });
    attachCheffyRecipe(
      {
        a: PASTA_COORD,
        title: 'Creamy tomato pasta with basil',
        servings: 6,
        ingredients: ['600 g pasta'],
        directions: ['Boil.'],
        activeStep: 1
      },
      { surface: 'cook' }
    );
    await tick();
    expect(appScroll.style.overflow).toBe('hidden');
    h.requireAuthMock.mockResolvedValueOnce(false);
    document.querySelector<HTMLButtonElement>('[data-testid="cheffy-recipe-signin-btn"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    expect(get(cheffyOpen)).toBe(false);
    expect(appScroll.style.overflow).toBe('auto');
  });
});
