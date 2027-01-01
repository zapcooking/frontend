// @vitest-environment jsdom
/** The sign-in card suggests signer apps to someone who has none, and pairs with one. */
import { afterEach, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  vault: null as { pubkey: string } | null,
  pairings: 0,
  pending: false
}));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: async () => {} }));
vi.mock('$app/stores', () => ({ page: writable({ url: new URL('http://localhost/login') }) }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));
vi.mock('$lib/nostr', () => ({ ndk: writable({}), userPublickey: writable('') }));
vi.mock('$lib/profileStore', () => ({ profileFor: () => writable({ status: 'loading' }) }));
vi.mock('$lib/authManager', () => ({ VaultConflictError: class extends Error {} }));
vi.mock('$lib/signOutWarning', () => ({ kitchenLeft: async () => ({ unsaved: [], unopened: 0 }) }));
vi.mock('$lib/savedPhrase', () => ({ hasSavedPhrase: () => false }));
vi.mock('$lib/passkeyVault', () => ({
  detectSupport: async () => 'none',
  getVaultRecord: () => h.vault,
  isCeremonyCancelled: () => false
}));

import SignInCard from './SignInCard.svelte';

const PAIRING = `nostrconnect://${'cd'.repeat(32)}?relay=wss%3A%2F%2Fr.example&secret=s`;
const signer = { getPublicKey() {}, signEvent() {} };
let card: SignInCard | null = null;
let authState: any;
async function open() {
  authState = {
    isAuthenticated: false,
    user: null,
    publicKey: '',
    authMethod: null,
    isLoading: false,
    error: null
  };
  const authManager = {
    isNIP07Available: () => !!(window as any).nostr,
    startNip46PairingUniversal: async () => ({ uri: `${PAIRING}${++h.pairings}`, relays: [] }),
    hasPendingNip46Pairing: () => h.pending,
    restartNip46ListenerIfPending: async () => {}
  };
  card = new SignInCard({ target: document.body, props: { authManager, authState } });
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const apps = () =>
  [...document.querySelectorAll('.signers a')].map((a) => a.querySelector('strong')!.textContent);

afterEach(() => {
  card?.$destroy();
  card = null;
  h.vault = null;
  h.pairings = 0;
  h.pending = false;
  vi.useRealTimers();
  delete (window as any).nostr;
  delete (window as any).matchMedia;
  vi.restoreAllMocks();
});

it('lists them, each opening its own site in a new tab', async () => {
  await open();
  expect(apps()).toEqual(['Sidecar', 'Coaster', 'Alby', 'Primal', 'Amber', 'Amethyst']);
  const links = [...document.querySelectorAll<HTMLAnchorElement>('.signers a')];
  expect(links.every((a) => a.href.startsWith('https://') && a.target === '_blank')).toBe(true);
  expect(new Set(links.map((a) => a.href)).size).toBe(6);
});

it('leaves them out for someone who has a signer', async () => {
  (window as any).nostr = signer;
  await open();
  expect(apps()).toEqual([]);
});

it('keeps them in place when a signer loads late, so nothing moves', async () => {
  await open();
  (window as any).nostr = signer;
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(apps().length).toBe(6);
});

it('leaves them out with a login saved here, until an extension is asked for and missing', async () => {
  h.vault = { pubkey: 'ab'.repeat(32) };
  await open();
  expect(apps()).toEqual([]);
  [...document.querySelectorAll('button')]
    .find((b) => b.textContent!.trim() === 'Use a Nostr extension')!
    .click();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(document.querySelector('[role=alert]')!.textContent).toContain('No browser extension found');
  expect(apps().length).toBe(6);
});

async function pair() {
  await open();
  const press = async (text: string) => {
    [...document.querySelectorAll('button')].find((b) => b.textContent!.includes(text))!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await press('More options');
  await press((window as any).matchMedia ? 'Signer app' : 'Scan QR');
}
const opener = () => document.querySelector<HTMLAnchorElement>('a[href^="nostrconnect:"]');

it('opens the signer app on a phone, with no QR code it could not scan', async () => {
  (window as any).matchMedia = () => ({ matches: true });
  await pair();
  expect(opener()!.getAttribute('href')).toBe(`${PAIRING}1`);
  expect(opener()!.textContent!.trim()).toBe('Open signer app');
  expect(document.querySelector('.qr-container')).toBe(null);
  expect(document.body.textContent).toContain('Copy Link');
});

it('shows the QR code everywhere else', async () => {
  await pair();
  expect(document.querySelector('.qr-container svg')).not.toBe(null);
  expect(opener()).toBe(null);
});

const tryAgain = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Try again');
/** Eight seconds after coming back to the page, and no sooner. */
async function comeBack() {
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(7900);
  expect(tryAgain()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(200);
  expect(tryAgain()).toBeTruthy();
}

it('offers another try soon after they come back from the signer app, with a new link', async () => {
  (window as any).matchMedia = () => ({ matches: true });
  await pair();
  vi.useFakeTimers();
  await comeBack();
  tryAgain()!.click();
  await vi.advanceTimersByTimeAsync(20);
  expect(opener()!.getAttribute('href')).toBe(`${PAIRING}2`);
  expect(tryAgain()).toBeUndefined();
  await comeBack();
});

it('offers another try after a reload that found no approval', async () => {
  h.pending = true;
  vi.useFakeTimers();
  const opened = open();
  await vi.advanceTimersByTimeAsync(5);
  await opened;
  expect(tryAgain()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(8000);
  tryAgain()!.click();
  await vi.advanceTimersByTimeAsync(20);
  expect(document.querySelector('.qr-container svg')).not.toBe(null);
});

/** Everything that leads to an app's own site or store, by its text. */
const links = () =>
  [...document.querySelectorAll<HTMLAnchorElement>('a[target=_blank]')].map((a) => ({
    text: a.textContent!.trim(),
    href: a.href
  }));
async function onPhone(userAgent: string) {
  (window as any).matchMedia = () => ({ matches: true });
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  await open();
}
async function pressLogo(name: string) {
  document.querySelector<HTMLElement>(`.signers button[aria-label="Sign in with ${name}"]`)!.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

it("signs in with Primal on an iPhone, and never leads to primal.net, which Primal opens itself", async () => {
  await onPhone('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)');
  expect(document.querySelector('.signers button[aria-label="Sign in with Amber"]')).toBe(null);
  await pressLogo('Primal');
  expect(h.pairings).toBe(1);
  expect(opener()!.getAttribute('href')).toBe(`${PAIRING}1`);
  expect(links().filter((l) => l.href.includes('primal.net'))).toEqual([]);
  const get = links().filter((l) => l.text.startsWith('Get '));
  expect(get.map((l) => l.text)).toEqual(['Get Primal']);
  expect(get[0].href).toContain('https://apps.apple.com/');
});

it('signs in with Primal or Amber on Android, with a link to get either', async () => {
  await onPhone('Mozilla/5.0 (Linux; Android 15; Pixel 8)');
  await pressLogo('Amber');
  expect(opener()!.getAttribute('href')).toBe(`${PAIRING}1`);
  await pressLogo('Primal');
  expect(opener()!.getAttribute('href')).toBe(`${PAIRING}2`);
  expect(links().filter((l) => l.href.includes('primal.net'))).toEqual([]);
  expect(links().map((l) => l.text).filter((t) => t.startsWith('Get '))).toEqual(['Get Amber', 'Get Primal']);
});

it('says the approval arrived while the signer app has yet to answer', async () => {
  (window as any).matchMedia = () => ({ matches: true });
  await pair();
  vi.useFakeTimers();
  await comeBack();
  card!.$set({ authState: { ...authState, isLoading: true } });
  await vi.advanceTimersByTimeAsync(5);
  expect(document.body.textContent).toContain('Approved. Waiting for your signer app…');
  expect(tryAgain()).toBeUndefined();
  // The signer app never answered.
  card!.$set({ authState: { ...authState, isLoading: false } });
  await vi.advanceTimersByTimeAsync(5);
  expect(document.body.textContent).toContain('Waiting for approval…');
  expect(tryAgain()).toBeTruthy();
});
