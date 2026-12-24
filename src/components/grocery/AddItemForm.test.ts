// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const h = vi.hoisted(() => ({ addItem: vi.fn(), other: null as unknown }));
vi.mock('$lib/stores/groceryStore', () => ({
  inferGroceryCategory: () => 'other',
  groceryStore: { addItem: h.addItem }
}));
vi.mock('$lib/otherTabAccount', async () => {
  const { writable } = await import('svelte/store');
  return { otherTabAccount: (h.other = writable(null)) };
});

import AddItemForm from './AddItemForm.svelte';

afterEach(() => (document.body.innerHTML = ''));

it("keeps what's typed while another account is signed in, and adds it after", () => {
  const other = h.other as ReturnType<typeof writable<string | null>>;
  new AddItemForm({ target: document.body, props: { listId: 'shop' } });
  const box = document.querySelector<HTMLInputElement>('input[placeholder="Add an item..."]')!;
  const enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  box.value = 'Tea';
  box.dispatchEvent(new Event('input'));

  other.set('ben');
  enter();
  expect(h.addItem).not.toHaveBeenCalled();
  expect(box.value).toBe('Tea');

  other.set(null);
  enter();
  expect(h.addItem).toHaveBeenCalledWith('shop', 'Tea', '', 'other');
});
