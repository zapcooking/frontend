// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import DialogScrollbar from './DialogScrollbar.svelte';

let bar: DialogScrollbar;
afterEach(() => {
  bar.$destroy();
  document.body.replaceChildren();
});

it('goes when a floating menu that made room to scroll does, though nothing changed size', async () => {
  const dialog = document.createElement('div');
  const menu = document.createElement('div');
  dialog.append(menu);
  document.body.append(dialog);
  Object.defineProperty(dialog, 'clientHeight', { value: 600 });
  Object.defineProperty(dialog, 'scrollHeight', { get: () => (menu.hidden ? 600 : 800) });
  bar = new DialogScrollbar({ target: dialog, props: { dialog } });
  await vi.waitFor(() => expect(dialog.querySelector('.thumb')).not.toBeNull());
  menu.hidden = true;
  await vi.waitFor(() => expect(dialog.querySelector('.thumb')).toBeNull());
});
