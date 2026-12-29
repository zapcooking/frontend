// @vitest-environment jsdom
/** Backups turn up while the screen is open: no button may move away under a finger. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WalletAdd from './WalletAdd.svelte';

const spark = (id: string, createdAt = 1) => ({
  id: `${id}-${createdAt}`,
  dTag: `spark-wallet-backup:${id}`,
  walletId: id,
  content: 'x',
  createdAt,
  encryptionMethod: 'nip44' as const,
  isLegacy: false
});

let screen: WalletAdd;
const picked = vi.fn();
const names = () => [...document.querySelectorAll('.card .name')].map((n) => n.textContent!.replace(/\s+/g, ' ').trim());
const button = (name: string, card = 0) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent!.trim() === name)[card];
const tap = (b: HTMLButtonElement) => b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
async function set(props: object) {
  screen.$set(props);
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  picked.mockReset();
  screen = new WalletAdd({ target: document.body, props: { looking: true } });
  for (const kind of ['restoreSpark', 'restoreNwc', 'create'] as const) screen.$on(kind, () => picked(kind));
});
afterEach(() => {
  screen.$destroy();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('a backup found later goes below the ones already there', async () => {
  await set({ nwc: true });
  const first = button('Restore');
  await set({ spark: [spark('aaaaaa11')] });
  expect(names()).toEqual(['NWC wallet', 'Spark wallet']);
  expect(button('Restore')).toBe(first);
  await set({ spark: [spark('bbbbbb22', 9), spark('aaaaaa11')] });
  expect(names()).toEqual(['NWC wallet', 'Spark walletaaaaaa', 'Spark walletbbbbbb']);
});

it('found together, Spark comes first', async () => {
  await set({ nwc: true, spark: [spark('aaaaaa11')], looking: false });
  expect(names()).toEqual(['Spark wallet', 'NWC wallet']);
});

it('the ones that were hidden are added at the end', async () => {
  await set({ nwc: true, spark: ['aaaaaa11', 'bbbbbb22', 'cccccc33'].map((id) => spark(id)), looking: false });
  expect(names()).toHaveLength(3);
  vi.advanceTimersByTime(1000);
  tap(button('Show 1 more'));
  await Promise.resolve();
  expect(names()).toEqual(['Spark walletaaaaaa', 'Spark walletbbbbbb', 'NWC wallet', 'Spark walletcccccc']);
});

it('a tap just as something moved does nothing; a moment later, or by keyboard, it works', async () => {
  await set({ nwc: true, looking: false });
  tap(button('Create a new wallet'));
  tap(button('Restore'));
  expect(picked).not.toHaveBeenCalled();
  button('Restore').click();
  expect(picked).toHaveBeenLastCalledWith('restoreNwc');
  vi.advanceTimersByTime(600);
  tap(button('Create a new wallet'));
  expect(picked).toHaveBeenLastCalledWith('create');
});

it('works at once when nothing has moved', () => {
  tap(button('Create a new wallet'));
  expect(picked).toHaveBeenCalledWith('create');
});
