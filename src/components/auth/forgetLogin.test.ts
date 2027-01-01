// @vitest-environment jsdom
/** "Forget this login on this device" says what only this login can open. */
import { afterEach, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const ME = 'ab'.repeat(32);
const h = vi.hoisted(() => ({ phraseOf: '' }));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: async () => {} }));
vi.mock('$app/stores', () => ({ page: writable({ url: new URL('http://localhost/login') }) }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));
vi.mock('$lib/nostr', () => ({
  ndk: writable({}),
  ndkReady: new Promise(() => {}),
  userPublickey: writable('')
}));
vi.mock('$lib/profileStore', () => ({ profileFor: () => writable({ status: 'loading' }) }));
vi.mock('$lib/authManager', () => ({ VaultConflictError: class extends Error {} }));
vi.mock('$lib/signOutWarning', () => ({ kitchenLeft: async () => ({ unsaved: [], unopened: 0 }) }));
vi.mock('$lib/savedPhrase', () => ({ hasSavedPhrase: (pubkey: string) => pubkey === h.phraseOf }));
vi.mock('$lib/passkeyVault', () => ({
  detectSupport: async () => 'full',
  getVaultRecord: () => ({ pubkey: ME }),
  isCeremonyCancelled: () => false
}));

import SignInCard from './SignInCard.svelte';

let card: SignInCard | null = null;
afterEach(() => {
  card?.$destroy();
  card = null;
});

const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
async function askToForget() {
  const authState: any = { isAuthenticated: false, publicKey: '', isLoading: false, error: null };
  const authManager = {
    isNIP07Available: () => false,
    hasPendingNip46Pairing: () => false,
    restartNip46ListenerIfPending: async () => {},
    savedLoginHasServerCopy: () => true
  };
  card = new SignInCard({ target: document.body, props: { authManager, authState } });
  await wait();
  [...document.querySelectorAll('button')]
    .find((b) => b.textContent!.trim() === 'Forget this login on this device')!
    .click();
  await wait();
  return [...document.querySelectorAll('.signin-forget-unsent')].map((p) => p.textContent);
}

it('mentions a Spark wallet saved here for this login', async () => {
  h.phraseOf = ME;
  const lines = await askToForget();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('Only this login can open its recovery phrase.');
});

it('adds nothing when the phrase here is of another account, or there is none', async () => {
  for (const owner of ['cd'.repeat(32), '']) {
    h.phraseOf = owner;
    expect(await askToForget()).toEqual([]);
    card?.$destroy();
    card = null;
  }
});
