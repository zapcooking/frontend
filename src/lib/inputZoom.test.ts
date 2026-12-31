// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { holdInputZoom } from './inputZoom';

const viewport = () => document.querySelector<HTMLMetaElement>('meta[name="viewport"]')!.content;
const PAGE = 'width=device-width, initial-scale=1.0';
const on = (userAgent: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);

beforeEach(() => {
  document.head.innerHTML = `<meta name="viewport" content="${PAGE}" />`;
});
afterEach(() => {
  holdInputZoom(false);
  vi.restoreAllMocks();
});

it('holds on an iPhone, once, and puts the page back as it was', () => {
  on('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)');
  holdInputZoom(true);
  holdInputZoom(true);
  expect(viewport()).toBe(`${PAGE}, maximum-scale=1`);
  holdInputZoom(false);
  expect(viewport()).toBe(PAGE);
});

it('leaves Android alone, where it would stop pinching', () => {
  on('Mozilla/5.0 (Linux; Android 16)');
  holdInputZoom(true);
  expect(viewport()).toBe(PAGE);
});

it('holds only while the Bitcoin Connect window is open', async () => {
  on('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)');
  const window_: Record<string, () => void> = {};
  const none = () => () => {};
  vi.doMock('@getalby/bitcoin-connect', () => ({
    init: () => {},
    onConnected: none,
    onDisconnected: none,
    onModalOpened: (cb: () => void) => ((window_.open = cb), () => {}),
    onModalClosed: (cb: () => void) => ((window_.close = cb), () => {})
  }));
  const { lightningService } = await import('./lightningService');
  await lightningService.init();
  expect(viewport()).toBe(PAGE);
  window_.open();
  expect(viewport()).toContain('maximum-scale=1');
  window_.close();
  expect(viewport()).toBe(PAGE);
});
