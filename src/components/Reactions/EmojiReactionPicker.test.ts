// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';

vi.mock('$lib/customEmojiStore', async () => ({
  emojiPacks: (await import('svelte/store')).writable([]),
  loadCustomEmoji: vi.fn()
}));

import EmojiReactionPicker from './EmojiReactionPicker.svelte';
import { emojiPacks } from '$lib/customEmojiStore';

Element.prototype.animate ??= vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) as never;
const pack = (title: string, n: number) => ({
  title,
  emojis: Array.from({ length: n }, (_, i) => ({ shortcode: `${title}${i}`, url: `https://i.example/${title}${i}.png` }))
});
let picker: EmojiReactionPicker;
async function open(...packs: ReturnType<typeof pack>[]) {
  (emojiPacks as any).set(packs);
  picker = new EmojiReactionPicker({ target: document.body });
  await tick();
}
const shown = () => [...document.querySelectorAll('.own-emoji button')].map((b) => b.getAttribute('title'));
const more = () => document.querySelector<HTMLButtonElement>('button.own-title');
afterEach(() => {
  picker.$destroy();
  document.body.replaceChildren();
});

it('shows one row of custom emoji, and every pack by name once expanded', async () => {
  await open(pack('hat', 4), pack('soup', 9));
  expect(shown()).toEqual([':hat0:', ':hat1:', ':hat2:', ':hat3:', ':soup0:', ':soup1:']);
  more()!.click();
  await tick();
  expect(shown()).toHaveLength(13);
  expect(more()!.getAttribute('aria-expanded')).toBe('true');
  expect([...document.querySelectorAll('.own-pack-name')].map((n) => n.textContent)).toEqual(['hat', 'soup']);
  more()!.click();
  await tick();
  expect(shown()).toHaveLength(6);
});

it('has nothing to expand when they fit, and no title without any', async () => {
  await open(pack('hat', 6));
  expect(shown()).toHaveLength(6);
  expect(more()).toBeNull();
  (emojiPacks as any).set([]);
  await tick();
  expect(document.querySelector('.own-title')).toBeNull();
});
