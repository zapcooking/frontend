// @vitest-environment jsdom
/**
 * A private draft shown as a finished recipe: nothing of it leaves the browser, and what needs
 * the recipe on relays isn't there. The real page, with stand-in connections.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const asked: string[] = [];
  // Some parts connect to relays by themselves, with a library that takes WebSocket when it
  // loads. No connection is ever opened here; what would have been sent is kept.
  globalThis.WebSocket = class {
    readyState = 1;
    onopen: (() => void) | null = null;
    constructor(url: string) {
      asked.push(`socket ${url}`);
      setTimeout(() => this.onopen?.());
    }
    send(message: string) {
      asked.push(message);
    }
    addEventListener() {}
    removeEventListener() {}
    close() {}
  } as unknown as typeof WebSocket;
  const id = { now: '' };
  return { asked, id, signed: vi.fn(), translate: vi.fn(), score: vi.fn(), profile: vi.fn() };
});
// Without this, nothing a component does once it's on the page would run here.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto() {}, afterNavigate() {}, beforeNavigate() {} }));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  const url = new URL('https://zap.cooking/drafts/x');
  const params = {
    get id() {
      return h.id.now;
    }
  };
  return { page: readable({ url, params }), navigating: readable(null) };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const ask = (filter: unknown) => void h.asked.push(JSON.stringify(filter));
  const ndk = {
    subscribe: (filter: unknown) => (ask(filter), { on() {}, start() {}, stop() {} }),
    fetchEvents: async (filter: unknown) => (ask(filter), new Set()),
    fetchEvent: async (filter: unknown) => (ask(filter), null),
    getUser: (who: object) => ({ ...who, fetchProfile: async () => null }),
    pool: { relays: new Map(), useTemporaryRelay() {} },
    debug: { extend: () => () => {} },
    signer: { sign: h.signed, user: async () => ({ pubkey: 'a'.repeat(64) }) }
  };
  return {
    ndk: writable(ndk),
    getNdkInstance: () => ndk,
    userPublickey: writable('a'.repeat(64)),
    ndkReady: Promise.resolve(),
    ensureNdkConnected: async () => {},
    getCurrentRelays: () => [],
    ndkConnected: writable(false)
  };
});
vi.mock('$lib/translation', () => ({ translate: h.translate }));
vi.mock('$lib/nourish/scoreResolver', async (original: () => Promise<object>) => ({
  ...(await original()),
  resolveScore: h.score
}));
vi.mock('$lib/profileResolver', async (original: () => Promise<object>) => ({
  ...(await original()),
  resolveProfileByPubkey: h.profile
}));

import NDK from '@nostr-dev-kit/ndk';
import { cleanupDraftStore, saveDraft, type RecipeDraft } from '$lib/draftStore';
import { recipeDraftPreviewEvent } from '$lib/recipeDraftPreview';
import { sousChefCookFlag } from '$lib/souschef/cook/flag';
import { translateOption } from '$lib/state';
import DraftPage from '../../routes/drafts/[id]/+page.svelte';
import Recipe from './Recipe.svelte';

const draft = {
  id: 'draft_1700000000000_abc1234',
  title: 'Secret soup',
  images: ['https://example.com/soup.jpg'],
  tags: [{ title: 'Soup' }],
  summary: 'Secret summary.',
  chefsnotes: 'Secret notes.',
  preptime: '10 min',
  cooktime: '30 min',
  servings: '4',
  ingredients: ['1 kg secret tomatoes'],
  directions: ['Secretly simmer.'],
  additionalMarkdown: 'Secret ending.',
  createdAt: 1,
  updatedAt: 2
} as RecipeDraft;

let page: Recipe | DraftPage;
/** The draft's own page, or the same recipe as if it were published. */
async function show(preview: boolean) {
  if (preview) {
    h.id.now = saveDraft(draft).draftId!;
    page = new DraftPage({ target: document.body });
  } else {
    const event = recipeDraftPreviewEvent(draft, 'a'.repeat(64), new NDK());
    page = new Recipe({ target: document.body, props: { event } });
  }
  await new Promise((r) => setTimeout(r, 100));
}
const text = () => document.body.textContent ?? '';
const controls = () =>
  [...document.querySelectorAll('button')].map((b) =>
    (b.getAttribute('aria-label') || b.title || b.textContent || '').replace(/\s+/g, ' ').trim()
  );

beforeEach(() => {
  h.asked.length = 0;
  h.signed.mockReset();
  h.translate.mockReset().mockResolvedValue('');
  h.score.mockReset().mockResolvedValue({ status: 'miss' });
  h.profile.mockReset().mockResolvedValue(null);
  sousChefCookFlag.set(true);
  HTMLCanvasElement.prototype.toDataURL = () => '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      h.asked.push(`${String(url)} ${String(init?.body ?? '')}`);
      return new Response('{}');
    })
  );
});
afterEach(() => {
  page?.$destroy();
  cleanupDraftStore();
  localStorage.clear();
  sousChefCookFlag.set(false);
  translateOption.set({ option: '', lang: '', data: '' });
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const ABOUT_IT = /secret|abc1234|draft_/i;
const sent = () => decodeURIComponent(h.asked.join('\n'));

it('sends nothing of the draft, and signs nothing', async () => {
  await show(true);
  expect(text()).toContain('Secret soup');
  expect(sent()).not.toMatch(ABOUT_IT);
  expect(h.signed).not.toHaveBeenCalled();
  page.$destroy();
  document.body.innerHTML = '';
  // The same recipe once published is asked about, so this test would notice.
  await show(false);
  expect(sent()).toMatch(ABOUT_IT);
});

it('leaves out every button that needs the recipe on relays', async () => {
  await show(true);
  expect(controls()).toEqual([
    'Print',
    'Edit',
    'View recipe image 1',
    '\u00bd\u00d7',
    '1\u00d7',
    '2\u00d7',
    '3\u00d7',
    '1 kg secret tomatoes',
    '1. Secretly simmer.'
  ]);
  page.$destroy();
  document.body.innerHTML = '';
  // This one needs its feature on, so the list above would miss it if it were off here.
  await show(false);
  expect(controls()).toContain('Cook with Sous Chef');
});

it('looks up no health score, and no address to zap', async () => {
  await show(true);
  expect(text()).toContain('Secret soup');
  expect(h.score).not.toHaveBeenCalled();
  // Only for the cook's own name and picture.
  expect(h.profile).toHaveBeenCalledTimes(1);
  page.$destroy();
  document.body.innerHTML = '';
  h.profile.mockClear();
  await show(false);
  expect(h.score).toHaveBeenCalled();
  expect(h.profile.mock.calls.length).toBeGreaterThan(1);
});

it('is never translated, and shows its own words', async () => {
  translateOption.set({ option: 'google', lang: 'es', data: 'https://proxy.example/' });
  await show(true);
  expect(h.translate).not.toHaveBeenCalled();
  expect(text()).toContain('Secret notes.');
  expect(text()).toContain('Secret ending.');
  page.$destroy();
  document.body.innerHTML = '';
  // A published recipe still is.
  await show(false);
  expect(h.translate).toHaveBeenCalled();
});
