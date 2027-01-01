// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canSignIn, detectExtensionName, watchExtensionName } from './extensionName';

const never = () => {
  throw new Error('called the extension');
};
const signer = (more: object = {}) => ({ getPublicKey: never, signEvent: never, ...more });
const win = window as any;

afterEach(() => {
  delete win.nostr;
  vi.useRealTimers();
});

describe('naming the signing extension', () => {
  it('knows each by its marker, without calling it', () => {
    expect(detectExtensionName({ nostr: signer({ isSidecar: true }) })).toBe('Sidecar');
    expect(detectExtensionName({ nostr: signer({ isCoaster: true }) })).toBe('Coaster');
    expect(detectExtensionName({ alby: {}, nostr: signer({ signSchnorr: never, on: never }) })).toBe('Alby');
    const nos2x = signer({
      _call() {
        window.postMessage({ ext: 'nos2x' }, '*');
      }
    });
    const horse = signer({
      _call() {
        console.log('%c[horse:%c1%c]');
      }
    });
    expect(detectExtensionName({ nostr: nos2x })).toBe('nos2x');
    expect(detectExtensionName({ nostr: horse })).toBe('horse');
  });

  it("knows Amethyst's own browser, once its signer is there", () => {
    expect(detectExtensionName({ __amethystBrowserExtras: true, nostr: signer() })).toBe('Amethyst');
    expect(detectExtensionName({ __amethystBrowserExtras: true })).toBeNull();
  });

  it('names the one that signs, not another that is installed too', () => {
    expect(detectExtensionName({ alby: {}, nostr: signer() })).toBeNull();
    expect(detectExtensionName({ alby: {}, nostr: signer({ isSidecar: true }) })).toBe('Sidecar');
    const alby = signer({ signSchnorr: never, on: never });
    expect(detectExtensionName({ alby: {}, nostr: alby, webln: { isSidecar: true } })).toBe('Alby');
  });

  it('falls back to the WebLN marker of older versions', () => {
    expect(detectExtensionName({ nostr: signer(), webln: { isSidecar: true } })).toBe('Sidecar');
    expect(detectExtensionName({ nostr: signer(), webln: { isCoaster: true } })).toBe('Coaster');
    expect(detectExtensionName({ webln: { isSidecar: true } })).toBeNull();
  });

  it('leaves the unknown, the unusable and the unreadable unnamed', () => {
    expect(detectExtensionName({})).toBeNull();
    expect(detectExtensionName({ nostr: signer() })).toBeNull();
    expect(detectExtensionName({ nostr: { isSidecar: true, getPublicKey: never } })).toBeNull();
    expect(canSignIn({ getPublicKey: never })).toBe(false);
    const locked = { get nostr() { throw new Error('no'); } };
    expect(detectExtensionName(locked)).toBeNull();
  });

  it('hears of one that loads late, once, and stops looking after a while', () => {
    vi.useFakeTimers();
    const told: string[] = [];
    watchExtensionName((name) => told.push(name));
    vi.advanceTimersByTime(3000);
    expect(told).toEqual([]);
    win.nostr = signer({ isCoaster: true });
    vi.advanceTimersByTime(3000);
    expect(told).toEqual(['Coaster']);
    delete win.nostr;
    watchExtensionName((name) => told.push(name));
    const stop = watchExtensionName((name) => told.push(name));
    stop();
    vi.advanceTimersByTime(20_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(told).toEqual(['Coaster']);
  });
});
