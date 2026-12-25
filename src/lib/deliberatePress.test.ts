import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESS_WAIT_MS, deliberatePress } from './deliberatePress';

/** Just enough of a button: events and attributes. */
class FakeButton extends EventTarget {
  attrs = new Map<string, string>();
  setAttribute = (name: string, value: string) => void this.attrs.set(name, value);
  removeAttribute = (name: string) => void this.attrs.delete(name);
}

let button: FakeButton;
let onYes: ReturnType<typeof vi.fn>;
let action: ReturnType<typeof deliberatePress>;

const send = (type: string, extra: object = {}) =>
  button.dispatchEvent(Object.assign(new Event(type), extra));
const tap = () => {
  send('pointerdown');
  send('click', { detail: 1 });
};
const later = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(() => {
  vi.useFakeTimers();
  button = new FakeButton();
  onYes = vi.fn();
  action = deliberatePress(button as unknown as HTMLElement, onYes as unknown as () => void);
});
afterEach(() => {
  action.destroy();
  vi.useRealTimers();
});

describe('deliberatePress', () => {
  it('ignores a press just after the question appears, and shows the button as not ready', () => {
    expect(button.attrs.get('aria-disabled')).toBe('true');
    tap();
    later(PRESS_WAIT_MS - 1);
    send('click');
    expect(onYes).not.toHaveBeenCalled();
  });

  it('counts one press made after the wait', () => {
    later(PRESS_WAIT_MS);
    expect(button.attrs.has('aria-disabled')).toBe(false);
    tap();
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('never counts someone who keeps tapping, until they pause', () => {
    for (let i = 0; i < 20; i++) {
      later(300);
      tap();
    }
    expect(onYes).not.toHaveBeenCalled();
    later(PRESS_WAIT_MS);
    tap();
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('ignores a press that began during the wait and ended after it', () => {
    send('pointerdown');
    later(PRESS_WAIT_MS * 3);
    send('click', { detail: 1 });
    expect(onYes).not.toHaveBeenCalled();
    tap();
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('ignores a click whose press began somewhere else, however late it ends', () => {
    later(PRESS_WAIT_MS * 3);
    send('click', { detail: 1 });
    send('click', { detail: 0, pointerType: 'touch' });
    expect(onYes).not.toHaveBeenCalled();
    tap();
    send('click', { detail: 1 });
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('ignores Enter held down, and counts a fresh Enter', () => {
    later(PRESS_WAIT_MS);
    send('keydown', { key: 'Enter', repeat: true });
    send('click');
    expect(onYes).not.toHaveBeenCalled();
    send('keydown', { key: 'Enter', repeat: false });
    send('click');
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('counts a click with no press before it, as screen readers send', () => {
    later(PRESS_WAIT_MS);
    send('click', { detail: 0, pointerType: '' });
    expect(onYes).toHaveBeenCalledTimes(1);
  });

  it('does nothing once removed', () => {
    later(PRESS_WAIT_MS);
    action.destroy();
    tap();
    expect(onYes).not.toHaveBeenCalled();
  });
});
