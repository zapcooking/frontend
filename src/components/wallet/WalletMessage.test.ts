// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const m = vi.hoisted(() => ({ follows: vi.fn() }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('me') };
});
vi.mock('$lib/wallet/follows', () => ({ followsOf: m.follows }));

import WalletActivityItem from './WalletActivityItem.svelte';
import WalletMessage from './WalletMessage.svelte';
import { walletModalSuspended } from '$lib/wallet/walletModalStore';

const PIC = 'https://image.example/soup.jpg';
const settle = () => new Promise((r) => setTimeout(r, 5));
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim() === name)!;
const img = () => document.querySelector<HTMLImageElement>('.picture img')!;
let shown: { $destroy(): void };
async function show(message: string, from: string | null) {
  shown = new WalletMessage({ target: document.body, props: { message, from } });
  await settle();
}

beforeEach(() => {
  m.follows.mockReset().mockResolvedValue(new Set(['friend']));
  Element.prototype.animate ??= (() => ({ cancel() {}, finished: Promise.resolve() })) as never;
  Element.prototype.scrollTo ??= (() => {}) as never;
});
afterEach(() => {
  shown.$destroy();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

it('opens a link only once they agreed, and shows where it goes', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await show('Look: https://www.example.com/soup', 'friend');
  button('example.com/soup').click();
  await settle();
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('https://www.example.com/soup');
  expect(get(walletModalSuspended)).toBe(true);
  button('Cancel').click();
  await settle();
  expect(open).not.toHaveBeenCalled();
  expect(get(walletModalSuspended)).toBe(false);
  button('example.com/soup').click();
  await settle();
  button('Open').click();
  expect(open).toHaveBeenCalledWith('https://www.example.com/soup', '_blank', 'noopener,noreferrer');
});

it('shows the picture of someone they follow, and enlarges it', async () => {
  await show(PIC, 'friend');
  expect(img().classList).not.toContain('blurred');
  button('Enlarge picture').click();
  await settle();
  expect(document.querySelector('.lightbox-image')).not.toBeNull();
  expect(get(walletModalSuspended)).toBe(true);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await settle();
  expect(get(walletModalSuspended)).toBe(false);
});

for (const [who, from, fails] of [
  ['someone they do not follow', 'stranger', false],
  ['nobody certain', null, false],
  ['anyone, when their follows cannot be read', 'friend', true]
] as const)
  it(`blurs a picture from ${who} until it is pressed`, async () => {
    if (fails) m.follows.mockRejectedValue(new Error('offline'));
    await show(PIC, from);
    expect(img().classList).toContain('blurred');
    button("Show picture from someone you don't follow").click();
    await settle();
    expect(img().classList).not.toContain('blurred');
    expect(document.querySelector('.lightbox-image')).toBeNull();
  });

it('does not take the word of a payment for who sent it', async () => {
  const friend = 'f'.repeat(64);
  m.follows.mockResolvedValue(new Set([friend]));
  const tx = { id: 'x', type: 'incoming', amount: 1, timestamp: 1, status: 'completed', pubkey: friend, comment: PIC };
  shown = new WalletActivityItem({ target: document.body, props: { tx: tx as never } });
  await settle();
  expect(img().classList).toContain('blurred');
  shown.$destroy();
  const signed = { by: friend, said: PIC };
  shown = new WalletActivityItem({ target: document.body, props: { tx: { ...tx, signed } as never } });
  await settle();
  expect(img().classList).not.toContain('blurred');
});
