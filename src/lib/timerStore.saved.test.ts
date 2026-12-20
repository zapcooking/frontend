import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { TimerItem } from './timerStore';

/** Timers saved before a reload: which still ring, and who loads the panel that rings them. */

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/native/notifications', () => ({}));

const NOW = 1_800_000_000_000;
let saved: Map<number, TimerItem>;
let reads: number;

/** Just enough IndexedDB for the store: one request or transaction at a time. */
function fakeIndexedDb() {
  const later = (target: Record<string, unknown>, handler: string, result?: unknown) => {
    queueMicrotask(() => {
      target.result = result;
      (target[handler] as (() => void) | undefined)?.();
    });
    return target;
  };
  const db = {
    transaction: (names: string[]) => {
      const isTimers = names[0] === 'timers';
      const tx: Record<string, unknown> = {
        objectStore: () => ({
          clear: () => isTimers && saved.clear(),
          put: (row: TimerItem) => isTimers && saved.set(row.id, row),
          getAll: () => {
            reads += 1;
            return later({}, 'onsuccess', [...saved.values()]);
          },
          get: () => later({}, 'onsuccess', undefined)
        })
      };
      return later(tx, 'oncomplete');
    }
  };
  return { open: () => later({}, 'onsuccess', db) };
}

function save(status: TimerItem['status'], endsInMs: number, id = 1) {
  saved.set(id, {
    id,
    label: 'Eggs',
    durationMs: 60_000,
    endsAt: NOW + endsInMs,
    status,
    createdAt: NOW - 60_000
  });
}

async function reload() {
  vi.resetModules();
  const store = await import('./timerStore');
  const statuses = () => get(store.timerStore).timers.map((t) => t.status);
  return { ...store, statuses };
}

beforeEach(() => {
  saved = new Map();
  reads = 0;
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('window', {});
  vi.stubGlobal('indexedDB', fakeIndexedDb());
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('timers after a reload', () => {
  it('a timer still running has to ring', async () => {
    save('running', 24_000);
    const t = await reload();
    expect(get(t.timerNeedsRinging)).toBe(false);
    await t.loadTimers();
    expect(get(t.timerNeedsRinging)).toBe(true);
  });

  it('one that ended while the page was closed is listed as done, and does not ring', async () => {
    save('running', -5_000);
    const t = await reload();
    await t.loadTimers();
    expect(t.statuses()).toEqual(['done']);
    expect(saved.get(1)?.status).toBe('done');
    expect(get(t.timerNeedsRinging)).toBe(false);
  });

  it('a paused timer, or none, has nothing to ring', async () => {
    const none = await reload();
    await none.loadTimers();
    expect(get(none.timerNeedsRinging)).toBe(false);
    save('paused', 24_000);
    const paused = await reload();
    await paused.loadTimers();
    expect(paused.statuses()).toEqual(['paused']);
    expect(get(paused.timerNeedsRinging)).toBe(false);
  });

  it('keeps a timer that ends while the panel downloads: it rings late, not never', async () => {
    save('running', 1_000);
    const t = await reload();
    await t.loadTimers(); // the layout
    vi.setSystemTime(NOW + 5_000);
    await t.loadTimers(); // the panel, mounting
    expect(t.statuses()).toEqual(['running']);
    expect(reads).toBe(1);
  });

  it('drops a finished timer after a while, without the panel', async () => {
    const t = await reload();
    save('done', -t.DONE_TIMER_EXPIRY_MS - 1, 1);
    save('running', -5_000, 2);
    await t.loadTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(get(t.timerStore).timers.map((x) => x.id)).toEqual([2]);
    await vi.advanceTimersByTimeAsync(t.DONE_TIMER_EXPIRY_MS);
    expect(t.statuses()).toEqual([]);
  });
});
