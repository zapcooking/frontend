// @vitest-environment jsdom

/** What closes the dialog, and what doesn't. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Modal from './Modal.svelte';

let modal: Modal;
let closed: number;
const dialog = () => document.querySelector('dialog')!;
const backdrop = () => dialog().parentElement!;
const fire = (el: Element, type: string) => el.dispatchEvent(new MouseEvent(type, { bubbles: true }));

function open(props: Record<string, unknown> = {}) {
  closed = 0;
  modal = new Modal({ target: document.body, props: { open: true, cleanup: () => closed++, ...props } });
}
/** Pressed on one element and let go on another: the click goes to what holds both. */
function press(from: Element, to: Element = from) {
  fire(from, 'pointerdown');
  fire(to, 'pointerup');
  fire(from === to ? from : backdrop(), 'click');
}

// Not in jsdom; the transitions ask for it.
Element.prototype.animate ??= vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) as never;
afterEach(() => {
  modal.$destroy();
  document.body.replaceChildren();
});

describe('Modal', () => {
  it('closes on a click on the background', () => {
    open();
    press(backdrop());
    expect(closed).toBe(1);
  });

  it('stays when a press only began or only ended there', () => {
    open();
    press(dialog(), backdrop()); // selecting text past the edge
    press(backdrop(), dialog());
    press(dialog());
    expect(closed).toBe(0);
  });

  it('stays when told to, and still closes with Escape', () => {
    open({ dismissOnBackdrop: false });
    press(backdrop());
    expect(closed).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(closed).toBe(1);
  });
});
