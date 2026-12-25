import { afterEach, expect, it, vi } from 'vitest';
import { onScreen } from './onScreen';

afterEach(() => vi.unstubAllGlobals());

const node = {} as Element;

it('follows the element on and off the screen, and ends off when it is removed', () => {
  let report: (entries: { isIntersecting: boolean }[]) => void = () => {};
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof report) {
        report = callback;
      }
      observe = observe;
      disconnect = disconnect;
    }
  );
  const seen: boolean[] = [];
  const action = onScreen(node, (isOnScreen) => seen.push(isOnScreen));
  expect(observe.mock.calls[0][0]).toBe(node);
  expect(seen).toEqual([]);

  report([{ isIntersecting: true }]);
  report([{ isIntersecting: true }, { isIntersecting: false }]);
  report([{ isIntersecting: false }, { isIntersecting: true }]);
  expect(seen).toEqual([true, false, true]);

  action.destroy();
  expect(disconnect.mock.calls.length).toBe(1);
  expect(seen.pop()).toBe(false);
});

it('counts as on screen until removed where the browser can’t tell', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const seen: boolean[] = [];
  onScreen(node, (isOnScreen) => seen.push(isOnScreen)).destroy();
  expect(seen).toEqual([true, false]);
});
