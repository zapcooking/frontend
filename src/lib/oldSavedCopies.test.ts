import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyOldSavedCopies } from './oldSavedCopies';

type Tables = Record<string, unknown[]>;
/** Database name → table → rows. Only the calls oldSavedCopies.ts makes. */
let databases: Record<string, Tables>;
let failing: string | undefined;

const later = (run: () => void) => void setTimeout(run, 0);
const fakeIndexedDB = {
  open(name: string) {
    const request: Record<string, any> = {};
    later(() => {
      if (name === failing) return request.onerror();
      const tables = databases[name];
      if (!tables) {
        request.transaction = { abort: () => later(() => request.onerror()) };
        return request.onupgradeneeded();
      }
      request.result = {
        objectStoreNames: Object.keys(tables),
        close() {},
        transaction(names: string[]) {
          const tx: Record<string, any> = {
            objectStore: (table: string) => ({
              clear() {
                if (!names.includes(table)) throw new Error('not in this transaction');
                tables[table] = [];
              }
            })
          };
          later(() => tx.oncomplete());
          return tx;
        }
      };
      request.onsuccess();
    });
    return request;
  }
};

/** `Object.keys` lists what is stored, as in a browser. */
function fakeStorage(entries: Record<string, string>) {
  const store = { ...entries } as Record<string, any>;
  const method = (name: string, value: unknown) => Object.defineProperty(store, name, { value });
  method('getItem', (key: string) => store[key] ?? null);
  method('setItem', (key: string, value: string) => (store[key] = value));
  method('removeItem', (key: string) => delete store[key]);
  return store;
}

const KEPT = {
  nostrcooking_relays: '["wss://own.example"]',
  zapcooking_recipe_drafts: 'draft',
  cache2_feed: 'new',
  outbox_relay_configs_v2: 'new'
};

describe('emptyOldSavedCopies', () => {
  let storage: Record<string, any>;
  beforeEach(() => {
    failing = undefined;
    databases = {
      'zapcooking-ndk-cache-db': { events: [1], profiles: [1], unpublishedEvents: [1] },
      'zapcooking-event-store': { events: [1] },
      ZapCookingCache: { cache: [1] },
      'zapcooking-publish-queue': { queue: [1] },
      'zapcooking-offline': { recipes: [1] },
      'zapcooking-ndk-cache-db-v2': { events: [1] }
    };
    storage = fakeStorage({
      ...KEPT,
      cache_feed: 'old',
      outbox_relay_configs: 'old',
      zc_popular_cooks_v1: 'old',
      zapcooking_reads_cover: 'old'
    });
    vi.stubGlobal('indexedDB', fakeIndexedDB);
    vi.stubGlobal('localStorage', storage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('empties the old copies and leaves everything else', async () => {
    await emptyOldSavedCopies();
    expect(databases).toEqual({
      'zapcooking-ndk-cache-db': { events: [], profiles: [], unpublishedEvents: [1] },
      'zapcooking-event-store': { events: [] },
      ZapCookingCache: { cache: [] },
      'zapcooking-publish-queue': { queue: [1] },
      'zapcooking-offline': { recipes: [1] },
      'zapcooking-ndk-cache-db-v2': { events: [1] }
    });
    expect(storage).toEqual({ ...KEPT, zc_old_saved_copies_emptied: '1' });
  });

  it('runs once', async () => {
    await emptyOldSavedCopies();
    databases.ZapCookingCache.cache = [2];
    await emptyOldSavedCopies();
    expect(databases.ZapCookingCache.cache).toEqual([2]);
  });

  it('tries again on the next visit when a database could not be opened', async () => {
    failing = 'ZapCookingCache';
    await expect(emptyOldSavedCopies()).rejects.toBeUndefined();
    failing = undefined;
    await emptyOldSavedCopies();
    expect(databases.ZapCookingCache.cache).toEqual([]);
  });
});
