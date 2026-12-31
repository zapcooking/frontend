// @vitest-environment jsdom
/** /login opened by someone whose saved sign-in was restored first. */
import { afterEach, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({ signedIn: true, goto: [] as string[] }));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: async (to: string) => void h.goto.push(to) }));
vi.mock('$app/stores', () => ({ page: writable({ url: new URL('http://localhost/login') }) }));
vi.mock('$lib/nostr', () => ({ ndk: writable({}), userPublickey: writable('') }));
vi.mock('$lib/authManager', () => ({
  createAuthManager: () => ({
    getState: () => ({
      isAuthenticated: h.signedIn,
      publicKey: h.signedIn ? 'ab'.repeat(32) : '',
      isLoading: false
    }),
    subscribe: () => () => {}
  })
}));
vi.mock('./SuggestedFollowsModal.svelte', () => import('../test/ContinueStub.svelte'));
vi.mock('./auth/VaultConflictDialog.svelte', () => import('../test/ContinueStub.svelte'));
vi.mock('./auth/SignInCard.svelte', () => import('../test/ContinueStub.svelte'));
vi.mock('./auth/SignupFlow.svelte', () => import('../test/ContinueStub.svelte'));
vi.mock('$lib/startSectionSettings', () => ({ startSectionTarget: () => '/feed' }));

import LoginOverlay from './LoginOverlay.svelte';
import { loginOverlayOpen } from '$lib/stores/loginOverlay';

let overlay: LoginOverlay | null = null;
afterEach(() => {
  overlay?.$destroy();
  h.goto.length = 0;
});
async function open() {
  loginOverlayOpen.set(true);
  overlay = new LoginOverlay({ target: document.body });
  await new Promise((resolve) => setTimeout(resolve, 5));
}

it('closes and moves on when already signed in', async () => {
  h.signedIn = true;
  await open();
  expect(get(loginOverlayOpen)).toBe(false);
  expect(h.goto).toEqual(['/feed']);
});

it('stays open for someone signed out', async () => {
  h.signedIn = false;
  await open();
  expect(get(loginOverlayOpen)).toBe(true);
  expect(h.goto).toEqual([]);
});
