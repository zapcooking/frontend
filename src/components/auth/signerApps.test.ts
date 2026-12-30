// @vitest-environment jsdom
/** The sign-in card suggests signer apps to someone who has none. */
import { afterEach, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const h = vi.hoisted(() => ({ vault: null as { pubkey: string } | null }));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: async () => {} }));
vi.mock('$app/stores', () => ({ page: writable({ url: new URL('http://localhost/login') }) }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));
vi.mock('$lib/nostr', () => ({ ndk: writable({}), userPublickey: writable('') }));
vi.mock('$lib/profileStore', () => ({ profileFor: () => writable({ status: 'loading' }) }));
vi.mock('$lib/authManager', () => ({ VaultConflictError: class extends Error {} }));
vi.mock('$lib/signOutWarning', () => ({ kitchenLeft: async () => [] }));
vi.mock('$lib/passkeyVault', () => ({
  detectSupport: async () => 'none',
  getVaultRecord: () => h.vault,
  isCeremonyCancelled: () => false
}));

import SignInCard from './SignInCard.svelte';

const signer = { getPublicKey() {}, signEvent() {} };
let card: SignInCard | null = null;
async function open() {
  const authState = {
    isAuthenticated: false,
    user: null,
    publicKey: '',
    authMethod: null,
    isLoading: false,
    error: null
  };
  const authManager = { isNIP07Available: () => !!(window as any).nostr };
  card = new SignInCard({ target: document.body, props: { authManager, authState } });
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const apps = () =>
  [...document.querySelectorAll('.signers a')].map((a) => a.querySelector('strong')!.textContent);

afterEach(() => {
  card?.$destroy();
  card = null;
  h.vault = null;
  delete (window as any).nostr;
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
