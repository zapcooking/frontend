/**
 * Loads the "hide everywhere" list ($lib/hiddenList) in the browser and hands it
 * to the filter. A copy is saved, so a later visit starts with it and a failed
 * load falls back to it. A failed load is never read as "nothing is hidden".
 */
import { browser } from '$app/environment';
import { setHiddenList } from './blockedAccounts';
import { parseHiddenList, HIDDEN_LIST_VERSION, type HiddenHashes } from './hiddenList';

export const HIDDEN_LIST_KEY = 'zc_hidden_list';
/** The longest a feed is held back. */
export const MAX_WAIT_MS = 1000;
/** A saved copy this new is good enough to start with. */
const RECENT_MS = 10 * 60 * 1000;
/** A tab left open asks again when it is looked at, this often at most. */
const AGAIN_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;

let first: Promise<void> | null = null;
let holdFeeds = false;
let askedAt = 0;

function applySaved(): void {
  let at = 0;
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_LIST_KEY) ?? 'null');
    const list = parseHiddenList(saved?.list);
    if (list) {
      setHiddenList(list);
      at = Number(saved.at) || 0;
    }
  } catch {
    // No copy, or it can't be read.
  }
  const age = Date.now() - at;
  holdFeeds = !(age >= 0 && age < RECENT_MS);
}

function save(list: HiddenHashes): void {
  try {
    const copy = { at: Date.now(), list: { version: HIDDEN_LIST_VERSION, ...list } };
    localStorage.setItem(HIDDEN_LIST_KEY, JSON.stringify(copy));
  } catch {
    // Private mode or no space: the list still works until the page is reloaded.
  }
}

async function load(): Promise<void> {
  askedAt = Date.now();
  try {
    const res = await fetch('/api/hidden', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const list = res.ok ? parseHiddenList(await res.json()) : null;
    if (!list) throw new Error(`no list (HTTP ${res.status})`);
    setHiddenList(list);
    save(list);
  } catch (err) {
    // What was there before stays.
    console.warn('[hidden list] not loaded:', err);
  }
}

/** The root layout calls this before any page loads its posts. */
export function startHiddenList(): void {
  if (!browser || first) return;
  applySaved();
  first = load().finally(() => (holdFeeds = false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - askedAt > AGAIN_MS) void load();
  });
}

/**
 * For a feed, before its first posts: done when the list is here, there is a
 * recent copy, or MAX_WAIT_MS is up. Then the feed is shown either way.
 */
export async function hiddenListReady(): Promise<void> {
  if (!first || !holdFeeds) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([first, new Promise((done) => (timer = setTimeout(done, MAX_WAIT_MS)))]);
  clearTimeout(timer);
}
