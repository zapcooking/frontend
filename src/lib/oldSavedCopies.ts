import { browser } from '$app/environment';

/**
 * Saved copies of posts, recipes and relay lists got new names, so the site
 * loads them fresh once. This empties the old ones to free the space. Nothing
 * reads them anymore, so it may fail: the next visit tries again.
 */
const DONE_KEY = 'zc_old_saved_copies_emptied';
const START_DELAY_MS = 30_000;

/** Old databases, and the tables in them that stay. */
const OLD_DATABASES: [name: string, keep: string[]][] = [
  // Holds posts NDK noted as not sent yet.
  ['zapcooking-ndk-cache-db', ['unpublishedEvents']],
  ['zapcooking-event-store', []],
  ['ZapCookingCache', []],
  ['zapcooking-relay-list-cache', []]
];
const OLD_KEYS = ['outbox_relay_configs', 'zc_popular_cooks_v1', 'zapcooking_reads_cover'];
const OLD_PREFIX = 'cache_';

/**
 * Empties the tables rather than deleting the database: a delete waits until
 * every tab that still has it open is closed.
 */
function emptyDatabase(name: string, keep: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let missing = false;
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      // It didn't exist. Don't create it.
      missing = true;
      request.transaction?.abort();
    };
    request.onerror = () => (missing ? resolve() : reject(request.error));
    request.onsuccess = () => {
      const db = request.result;
      const tables = [...db.objectStoreNames].filter((table) => !keep.includes(table));
      if (!tables.length) {
        db.close();
        return resolve();
      }
      try {
        const tx = db.transaction(tables, 'readwrite');
        for (const table of tables) tx.objectStore(table).clear();
        tx.oncomplete = () => (db.close(), resolve());
        tx.onabort = () => (db.close(), reject(tx.error));
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

export async function emptyOldSavedCopies(): Promise<void> {
  if (localStorage.getItem(DONE_KEY)) return;
  for (const key of Object.keys(localStorage)) {
    if (OLD_KEYS.includes(key) || key.startsWith(OLD_PREFIX)) localStorage.removeItem(key);
  }
  for (const [name, keep] of OLD_DATABASES) await emptyDatabase(name, keep);
  localStorage.setItem(DONE_KEY, '1');
}

export function scheduleOldSavedCopies(): void {
  if (!browser) return;
  setTimeout(() => {
    emptyOldSavedCopies().catch((e) => console.debug('[SavedCopies] Not emptied yet:', e));
  }, START_DELAY_MS);
}
