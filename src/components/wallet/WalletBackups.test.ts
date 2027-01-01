// @vitest-environment jsdom
/** Saving an NWC backup asks first whenever it may take another wallet's place. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ saved: vi.fn(), ours: vi.fn() }));
vi.mock('$lib/wallet/walletBackupSearch', () => ({ savedBackups: m.saved }));
vi.mock('$lib/wallet/nwcBackup', () => ({ isOurNwcBackupOf: m.ours }));

import WalletBackups from './WalletBackups.svelte';

let shown: WalletBackups;
const saves = vi.fn();
const settle = () => new Promise((r) => setTimeout(r, 5));
const press = async (name: string) => {
  const b = [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
  expect(b, name).toBeTruthy();
  b!.click();
  await settle();
};
async function show(saved: object, ours: boolean | null = null) {
  m.saved.mockResolvedValue({ spark: {}, ...saved });
  m.ours.mockResolvedValue(ours);
  const wallet = { id: 1, kind: 3, name: 'Hub', active: true, data: 'nostr+walletconnect://x' };
  shown = new WalletBackups({
    target: document.body,
    props: { wallet: wallet as never, pubkey: 'a'.repeat(64), canSave: true }
  });
  shown.$on('save', saves);
  await settle();
}
beforeEach(() => saves.mockReset());
afterEach(() => {
  shown.$destroy();
  document.body.innerHTML = '';
});

it('asks when some relays did not answer', async () => {
  await show({ complete: false });
  await press('Back up to Nostr');
  expect(saves).not.toHaveBeenCalled();
  expect(document.querySelector('[role=alert]')!.textContent).toContain("Some relays didn't answer");
  await press('Not now');
  expect(document.querySelector('[role=alert]')).toBeNull();
  await press('Back up to Nostr');
  await press('Back up anyway');
  expect(saves).toHaveBeenCalledTimes(1);
});

it('asks when the backup there is of another wallet', async () => {
  await show({ complete: true, nwc: 1_700_000_000 }, false);
  await press('Back up to Nostr');
  expect(saves).not.toHaveBeenCalled();
  await press('Replace it');
  expect(saves).toHaveBeenCalledTimes(1);
});

it('saves at once when there is none, or it is of this wallet', async () => {
  await show({ complete: true });
  await press('Back up to Nostr');
  expect(saves).toHaveBeenCalledTimes(1);
  shown.$destroy();
  await show({ complete: false, nwc: 1_700_000_000 }, true);
  await press('Back up again');
  expect(saves).toHaveBeenCalledTimes(2);
});

it('a wallet made just now: no talk of relays, and a way on without a backup', async () => {
  // The relays never answer.
  m.saved.mockReturnValue(new Promise(() => {}));
  const done = vi.fn();
  shown = new WalletBackups({
    target: document.body,
    props: {
      wallet: { id: 1, kind: 4, name: 'Spark', active: true, data: '0123456789abcdef' } as never,
      pubkey: 'a'.repeat(64),
      canSave: true,
      created: true
    }
  });
  shown.$on('save', saves);
  shown.$on('done', done);
  await settle();
  const text = () => document.body.textContent!;
  expect(text()).toContain('Your wallet is ready');
  expect(text()).not.toMatch(/relay|No backup found|Delete backup/);
  await press('Back up to Nostr');
  expect(saves).toHaveBeenCalledTimes(1);
  expect(text().replace(/\s+/g, ' ')).toContain('Without a backup or the recovery phrase, nobody can get your money back');
  await press('Back up later');
  expect(done).toHaveBeenCalledTimes(1);
  // Backed up: the way on is the main button.
  shown.$set({ savedNow: true });
  await settle();
  expect(text()).toContain('Saved to Nostr');
  expect(text()).not.toMatch(/Back up later|nobody can get your money back/);
  await press('Continue');
  expect(done).toHaveBeenCalledTimes(2);
});
