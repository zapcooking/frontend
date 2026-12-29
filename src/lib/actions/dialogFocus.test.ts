// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { dialogFocus } from './dialogFocus';

/** jsdom doesn't move focus on Tab, so every move seen here is the window's own. */
const tab = (shiftKey = false) => {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true
  });
  document.activeElement!.dispatchEvent(event);
  return { at: document.activeElement!.id, handled: event.defaultPrevented };
};

describe('keyboard focus in a window', () => {
  beforeEach(() => {
    document.body.innerHTML = `<button id="opener"></button>
      <div id="window" tabindex="-1"><button id="close"></button><input id="name" />
      <button id="off" disabled></button><button id="save"></button></div>`;
    document.getElementById('opener')!.focus();
  });
  const open = () => dialogFocus(document.getElementById('window')!);

  it('moves to every control in turn and comes round again, in both directions', () => {
    open();
    expect(document.activeElement!.id).toBe('window');
    expect([tab(), tab(), tab(), tab()].map((t) => t.at)).toEqual([
      'close',
      'name',
      'save',
      'close'
    ]);
    expect([tab(true), tab(true)].map((t) => t.at)).toEqual(['save', 'name']);
  });
  it('goes to the last control on Shift and Tab from the window itself', () => {
    open();
    expect(tab(true)).toEqual({ at: 'save', handled: true });
  });
  it('never lets the browser move it, which in Safari would leave the window', () => {
    open();
    document.getElementById('name')!.focus();
    expect(tab()).toEqual({ at: 'save', handled: true });
  });
  it('passes over a control that cannot take focus', () => {
    open();
    document.getElementById('name')!.focus = () => {};
    tab();
    expect(tab().at).toBe('save');
  });
  it('goes back to what opened the window', () => {
    open().destroy();
    expect(document.activeElement!.id).toBe('opener');
  });
});
