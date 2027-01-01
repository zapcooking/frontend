// @vitest-environment jsdom

/** The bar along the top of the expanded composer. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, readable } from 'svelte/store';
import { tick } from 'svelte';

const destroy = vi.fn();
let setPosting: (on: boolean) => void;
// What it imports connects to relays on load: not from a test.
vi.hoisted(() => {
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    close() {}
    send() {}
  } as never;
});
vi.mock('$app/stores', () => ({ page: readable({ url: new URL('https://zap.cooking/') }) }));
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: vi.fn() }));
vi.mock('$lib/sidecar/mount', () => ({
  mountMonoComposer: async (into: HTMLElement, opts: { onPostingChange: (on: boolean) => void }) => {
    setPosting = opts.onPostingChange;
    into.innerHTML = '<button id="first">first</button><button id="last">last</button>';
    return { destroy, setTab() {}, showDrafts() {} };
  }
}));

import MonoComposerModal from './MonoComposerModal.svelte';
import { monoComposerTab, openMonoComposer } from '$lib/monoComposerStore';
import { composerExpanded } from '$lib/composerSize';

let modal: MonoComposerModal;
const back = () => document.querySelector<HTMLButtonElement>('[aria-label="Save draft and go back"]');
const tab = (shiftKey = false) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true }));

Element.prototype.animate ??= vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) as never;
beforeEach(async () => {
  destroy.mockClear();
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  composerExpanded.set(true);
  openMonoComposer('notes');
  modal = new MonoComposerModal({ target: document.body });
  await vi.waitFor(() => expect(document.getElementById('last')).not.toBeNull());
});
afterEach(() => {
  modal.$destroy();
  monoComposerTab.set(null);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('closes the composer from its arrow, which is what saves the draft', async () => {
  back()!.click();
  await tick();
  expect(get(monoComposerTab)).toBeNull();
  expect(destroy).toHaveBeenCalledTimes(1);
});

it('closes the same way from the logo beside the arrow', async () => {
  const logos = document.querySelectorAll<HTMLElement>('#dialog-bar img');
  expect(logos).toHaveLength(2); // one per light and dark
  logos[1].click();
  await tick();
  expect(get(monoComposerTab)).toBeNull();
  expect(destroy).toHaveBeenCalledTimes(1);
});

it('does not close from its arrow while a post goes out', async () => {
  setPosting(true);
  await tick();
  back()!.click();
  await tick();
  expect(get(monoComposerTab)).toBe('notes');
  expect(destroy).not.toHaveBeenCalled();
  setPosting(false);
  await tick();
  back()!.click();
  expect(get(monoComposerTab)).toBeNull();
});

it('is there only while expanded', async () => {
  composerExpanded.set(false);
  await tick();
  expect(back()).toBeNull();
});

it('is part of what Tab goes around', () => {
  document.getElementById('last')!.focus();
  tab();
  expect(document.activeElement).toBe(back());
  tab(true);
  expect(document.activeElement).toBe(document.getElementById('last'));
});
