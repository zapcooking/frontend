// @vitest-environment jsdom
/**
 * /wallet leaves the wallet open on the start page (#1288). The wallet closes on every page
 * change, so it has to be opened after the move, not before. The real page and the real wallet
 * window; only what's inside the window is left out, and a pretend `goto`.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';
import { get } from 'svelte/store';

const m = vi.hoisted(() => ({ goto: vi.fn(), arrived: [] as (() => void)[] }));

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({
  goto: m.goto,
  afterNavigate: (then: () => void) => m.arrived.push(then)
}));
vi.mock('$lib/wallet/webln', async () => ({
  weblnConnected: (await import('svelte/store')).writable(false)
}));
vi.mock('$lib/wallet/bitcoinConnect', async () => ({
  bitcoinConnectEnabled: (await import('svelte/store')).writable(false)
}));
vi.mock(
  '../../components/wallet/WalletPanel.svelte',
  () => import('../../components/landing/Arrow.svelte')
);

import { closeWallet, walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletModal from '../../components/wallet/WalletModal.svelte';
import WalletPage from './+page.svelte';

const mounted: SvelteComponent[] = [];
const soon = () => new Promise((resolve) => setTimeout(resolve));
/** As SvelteKit does it: everyone is told of the page change, then `goto` is done. */
let arrive: () => void;

beforeEach(() => {
  closeWallet();
  m.arrived.length = 0;
  m.goto.mockReset().mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        arrive = () => {
          m.arrived.forEach((then: () => void) => then());
          resolve();
        };
      })
  );
  mounted.push(new WalletModal({ target: document.body }));
  mounted.push(new WalletPage({ target: document.body }));
});
afterEach(() => {
  mounted.splice(0).forEach((c) => c.$destroy());
  document.body.innerHTML = '';
});

it('goes to the start page, and the wallet is open there', async () => {
  await soon();
  expect(m.goto).toHaveBeenCalledOnce();
  expect(m.goto).toHaveBeenCalledWith('/', { replaceState: true });
  arrive();
  await soon();
  expect(get(walletModalOpen)).toBe(true);
  expect(document.querySelector('dialog .wallet-modal-body svg')).toBeTruthy();
});

it('the next page change still closes it', async () => {
  await soon();
  arrive();
  await soon();
  expect(get(walletModalOpen)).toBe(true);
  m.arrived.forEach((then: () => void) => then());
  expect(get(walletModalOpen)).toBe(false);
});
