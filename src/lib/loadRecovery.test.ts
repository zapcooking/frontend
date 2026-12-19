import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The load recovery is an inline script in app.html, so these run that script
 * itself against a stand-in window. scripts/qa/chunk-recovery/demo.mjs covers
 * the same behavior in a real browser.
 */
const html = readFileSync(new URL('../app.html', import.meta.url), 'utf-8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .filter((body) => body.includes('zc:recovery-reload'));

type Handler = (event: any) => void;
const KEY = 'zc:recovery-reload';
const FAILED = 'Failed to fetch dynamically imported module: https://zap.cooking/_app/x.js';

let storage: Map<string, string>;

/** One page load in the same tab: storage carries over, everything else is new. */
function openPage(
  options: { onLine?: boolean; storageBlocked?: boolean; appLoaded?: boolean } = {}
) {
  const handlers: Record<string, Handler> = {};
  const listen = (type: string, handler: Handler) => (handlers[type] = handler);
  const bars: any[] = [];
  const element = () => {
    const el: any = { style: {}, children: [], attrs: {} as Record<string, string> };
    el.setAttribute = (k: string, v: string) => (el.attrs[k] = v);
    el.appendChild = (child: any) => el.children.push(child);
    el.remove = () => bars.splice(bars.indexOf(el), 1);
    return el;
  };
  const document = {
    addEventListener: listen,
    createElement: element,
    getElementById: (id: string) => bars.find((b) => b.id === id) ?? null,
    documentElement: { appendChild: (el: any) => bars.push(el) }
  };
  const window = { addEventListener: listen, __zcAppLoaded: options.appLoaded };
  const location = { reload: vi.fn() };
  const sessionStorage = {
    getItem: (k: string) => {
      if (options.storageBlocked) throw new Error('blocked');
      return storage.get(k) ?? null;
    },
    setItem: (k: string, v: string) => void storage.set(k, v)
  };
  new Function(
    'window',
    'document',
    'location',
    'sessionStorage',
    'navigator',
    'console',
    script[0]
  )(
    window,
    document,
    location,
    sessionStorage,
    { onLine: options.onLine ?? true },
    { warn: () => {} }
  );
  const fire = (type: string, detail: object) => {
    const event = { preventDefault: vi.fn(), ...detail };
    handlers[type](event);
    return event;
  };
  return {
    reload: location.reload,
    bars,
    type: () => fire('input', {}),
    failFile: () => fire('vite:preloadError', { payload: new Error(FAILED) }),
    reject: (message: string) => fire('unhandledrejection', { reason: new Error(message) })
  };
}

beforeEach(() => {
  storage = new Map();
});

describe('load recovery in app.html', () => {
  it('is one script, ahead of everything SvelteKit loads', () => {
    expect(script).toHaveLength(1);
    expect(html.indexOf(script[0])).toBeLessThan(html.indexOf('%sveltekit.head%'));
  });

  it('reloads once when several files fail together', () => {
    const page = openPage();
    const events = [page.failFile(), page.failFile(), page.failFile()];
    expect(page.reload).toHaveBeenCalledTimes(1);
    for (const event of events) expect(event.preventDefault).toHaveBeenCalled();
    expect(page.bars).toHaveLength(0);
  });

  it('never reloads twice in a tab session; the second failure shows the button', () => {
    openPage().failFile();
    for (let i = 0; i < 3; i += 1) {
      const page = openPage();
      // Not prevented, so the page's own error handling still runs.
      expect(page.failFile().preventDefault).not.toHaveBeenCalled();
      page.failFile();
      expect(page.reload).not.toHaveBeenCalled();
      expect(page.bars).toHaveLength(1);
    }
  });

  it('keeps the limit for a tab that already reloaded under the old handler', () => {
    storage.set(KEY, JSON.stringify({ errors: 1, reloadedAt: 123, lastError: 'x' }));
    const page = openPage();
    page.failFile();
    expect(page.reload).not.toHaveBeenCalled();
    expect(JSON.parse(storage.get(KEY)!)).toMatchObject({ errors: 2, reloadedAt: 123 });
  });

  it('does not reload after someone has typed, and does not use up the reload', () => {
    const page = openPage();
    page.type();
    page.failFile();
    expect(page.reload).not.toHaveBeenCalled();
    expect(page.bars[0].children[0].textContent).toContain("anything you've typed");
    const next = openPage();
    next.failFile();
    expect(next.reload).toHaveBeenCalledTimes(1);
  });

  it('shows the button instead when offline or when storage is blocked', () => {
    for (const options of [{ onLine: false }, { storageBlocked: true }]) {
      const page = openPage(options);
      page.failFile();
      expect(page.reload).not.toHaveBeenCalled();
      expect(page.bars).toHaveLength(1);
    }
  });

  it('treats a corrupt record as a fresh start', () => {
    storage.set(KEY, '{nope');
    const page = openPage();
    page.failFile();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('covers the files that start the app, in every browser wording', () => {
    for (const message of [
      FAILED,
      'error loading dynamically imported module: https://zap.cooking/_app/x.js',
      'Importing a module script failed.'
    ]) {
      storage.clear();
      const page = openPage();
      page.reject(message);
      expect(page.reload).toHaveBeenCalledTimes(1);
    }
  });

  it('ignores other rejections, and all of them once the app has loaded', () => {
    const starting = openPage();
    starting.reject('Failed to fetch');
    const running = openPage({ appLoaded: true });
    running.reject(FAILED);
    expect(starting.reload).not.toHaveBeenCalled();
    expect(running.reload).not.toHaveBeenCalled();
    expect(running.bars).toHaveLength(0);
  });

  it('has a working Reload button and can be dismissed', () => {
    const page = openPage({ onLine: false });
    page.failFile();
    const [, reload, dismiss] = page.bars[0].children;
    expect(page.bars[0].attrs.role).toBe('alert');
    expect(reload.textContent).toBe('Reload');
    reload.onclick();
    expect(page.reload).toHaveBeenCalledTimes(1);
    dismiss.onclick();
    expect(page.bars).toHaveLength(0);
  });
});
