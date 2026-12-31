/**
 * Syncing cooking preferences and favorites, for the signed-in account: binds
 * `$lib/services/cookingSyncService` to where this device keeps them, says how
 * it's going, and runs it when the app opens and after a change.
 *
 * The root layout loads this only while `cookingSyncFlag` is on.
 */
import { browser } from '$app/environment';
import { derived, get, writable, type Readable } from 'svelte/store';
import { askAgain } from '$lib/askAgain';
import { cookingSyncFlag, cookingSyncOn, cookingSyncProblem } from '$lib/cookingSync/flag';
import { readLocalItems, writeLocalItems } from '$lib/cookingSync/local';
import { cookingSyncStorageKey, readSync, type SyncStorage } from '$lib/cookingSync/storage';
import { userPublickey } from '$lib/nostr';
import {
  answerFavorites,
  confirmReplace,
  confirmTurnOn,
  forgetCooking,
  forgetCookingHere,
  noteNow,
  replaceCookingRecord,
  startTurnOn,
  stopCookingEverywhere,
  stopCookingHere,
  syncCooking,
  type Confirmed,
  type CookingItems,
  type SyncResult,
  type TurnOnStart
} from '$lib/services/cookingSyncService';
import type { TurnOnChoices } from '$lib/cookingSync/device';
import { keepers, refreshKeepers, removeAllKeepers } from '$lib/stores/keepers';
import {
  autoMemorySetting,
  forgetKitchenMemory,
  kitchenProfileMeta,
  refreshKitchenProfile,
  savedKitchenProfile,
  setAutoMemory,
  writeSyncedProfile
} from '$lib/stores/kitchenProfile';

/** After a change, for the ones that follow right away: a signer may ask about each save. */
const SAVE_AFTER_MS = 4000;
/** Coming back to the page looks again, but not more often than this. */
const LOOK_AGAIN_MS = 5 * 60 * 1000;

export interface CookingSyncView {
  pubkey: string;
  /** `never`: it has never been on here. */
  mode: SyncResult['mode'];
  /** Reading or saving now. */
  busy: boolean;
  /** How the last try went. Null before the first one. */
  result: SyncResult | null;
  /** A forget or a stop hasn't reached the other devices' copy yet. */
  idsWaiting: boolean;
}

function storage(): SyncStorage | null {
  if (!browser) return null;
  try {
    return localStorage;
  } catch {
    return null;
  }
}
const account = (): string =>
  String(get(userPublickey) ?? '')
    .trim()
    .toLowerCase();

/** While a sync writes here, the stores change without the cook having changed anything. */
let writing = false;
function whileWriting(write: () => boolean): boolean {
  writing = true;
  try {
    return write();
  } finally {
    writing = false;
  }
}

/** What this device keeps. Everything but `read` is only for the account that's signed in. */
export const cookingItems: CookingItems = {
  storage,
  read(pubkey) {
    const from = storage();
    const found = from && readLocalItems(from, pubkey);
    if (!found || pubkey !== account()) return null;
    refreshKitchenProfile();
    return { ...found, autoMemory: get(autoMemorySetting) ? 'on' : 'off' };
  },
  write(pubkey, items) {
    const to = storage();
    if (!to || pubkey !== account()) return false;
    return whileWriting(() => {
      const ok = writeSyncedProfile(pubkey, () => writeLocalItems(to, pubkey, items));
      refreshKeepers();
      return ok;
    });
  },
  setAutoMemory(pubkey, value) {
    if (pubkey !== account()) return false;
    return whileWriting(() => {
      refreshKitchenProfile();
      if (get(autoMemorySetting) !== (value === 'on')) {
        setAutoMemory(value === 'on');
        // Read back from the device: the store alone would forget it.
        refreshKitchenProfile();
      }
      return get(autoMemorySetting) === (value === 'on');
    });
  },
  /** The same as "Forget everything" (design, section 9A). Automatic memory stays as it is. */
  clear(pubkey) {
    if (pubkey !== account()) return false;
    return whileWriting(() => {
      const keepersGone = removeAllKeepers();
      return forgetKitchenMemory() && keepersGone;
    });
  }
};

function look(pubkey: string): Pick<CookingSyncView, 'mode' | 'idsWaiting'> {
  const found = readSync(storage(), pubkey);
  if (found.status !== 'ok') return { mode: 'never', idsWaiting: false };
  const { mode, unsentIds } = found.stored.state;
  return { mode, idsWaiting: unsentIds.length > 0 };
}
const fresh = (pubkey: string): CookingSyncView => ({
  pubkey,
  ...look(pubkey),
  busy: false,
  result: null
});

const view = writable<CookingSyncView>(fresh(account()));
export const cookingSync: Readable<CookingSyncView> = { subscribe: view.subscribe };

userPublickey.subscribe(() => view.set(fresh(account())));
derived([view, cookingSyncFlag], ([$view, $flag]) => $flag && $view.mode === 'on').subscribe((on) =>
  cookingSyncOn.set(on)
);
derived(
  [view, cookingSyncFlag],
  ([$view, $flag]) => $flag && $view.mode === 'on' && !!$view.result?.problem
).subscribe((wrong) => cookingSyncProblem.set(wrong));

function refresh(pubkey: string, more: Partial<CookingSyncView> = {}): void {
  // An answer for an account that has since signed out is dropped.
  view.update((v) => (v.pubkey === pubkey ? { ...v, ...look(pubkey), ...more } : v));
}

/** This device has ever synced this account. Read now: another tab may just have turned it on. */
export function everSynced(): boolean {
  return get(cookingSyncFlag) && look(account()).mode !== 'never';
}

let tries = 0;
async function during(work: (pubkey: string) => Promise<SyncResult | null>): Promise<void> {
  const pubkey = account();
  if (!pubkey) return;
  const mine = ++tries;
  refresh(pubkey, { busy: true });
  let result: SyncResult | null = null;
  try {
    result = await work(pubkey);
  } finally {
    const done = mine === tries ? { busy: false } : {};
    refresh(pubkey, result ? { ...done, result } : done);
  }
}

/** Takes in what other devices saved, and saves what's here. `tapped`: the cook asked for it. */
export function syncNow({ tapped = false } = {}): Promise<void> {
  if (!everSynced()) return Promise.resolve();
  return during((pubkey) =>
    syncCooking(cookingItems, pubkey, tapped ? { again: askAgain() } : undefined)
  );
}

export const prepareSync = (): Promise<TurnOnStart> =>
  startTurnOn(cookingItems, account(), askAgain());

/** `changed`: what was shown is out of date, so the cook has to look again. */
export async function confirmSync(
  pubkey: string,
  start: Extract<TurnOnStart, { status: 'ready' }>,
  choices: TurnOnChoices
): Promise<Confirmed> {
  if (pubkey !== account()) return { status: 'stopped', problem: 'account' };
  const done = await confirmTurnOn(cookingItems, pubkey, start, choices);
  refresh(pubkey, done.status === 'on' ? { result: done.result } : {});
  return done;
}

/** The record makes no sense, sync is off here, and the cook said to replace it. */
export async function confirmReplaceSync(
  pubkey: string,
  start: Extract<TurnOnStart, { status: 'replace' }>
): Promise<Confirmed> {
  if (pubkey !== account()) return { status: 'stopped', problem: 'account' };
  const done = await confirmReplace(cookingItems, pubkey, start);
  refresh(pubkey, done.status === 'on' ? { result: done.result } : {});
  return done;
}

export function stopSync(where: 'device' | 'all'): boolean {
  const pubkey = account();
  const ok = (where === 'device' ? stopCookingHere : stopCookingEverywhere)(cookingItems, pubkey);
  refresh(pubkey, ok ? { result: null } : {});
  if (ok && where === 'all') void syncNow({ tapped: true });
  return ok;
}

/**
 * "Forget everything". `device`: only while sync is off here. Nothing is sent, and
 * the synced copy stays. `all`: every other device that has synced clears when it next
 * opens, except where sync was turned off with "On this device".
 */
export function forgetEverywhere(where: 'device' | 'all'): boolean {
  const pubkey = account();
  // Refused if sync was turned on in another tab since the question.
  if (where === 'device') return forgetCookingHere(cookingItems, pubkey);
  const ok = forgetCooking(cookingItems, pubkey);
  refresh(pubkey);
  if (ok) void syncNow({ tapped: true });
  return ok;
}

/** Favorites this device has and the record doesn't: those left out are removed. */
export function answerSync(leaveOut: readonly string[]): boolean {
  const pubkey = account();
  const ok = answerFavorites(cookingItems, pubkey, leaveOut);
  // Not on any more: the question goes away.
  if (!ok) refresh(pubkey, look(pubkey).mode === 'on' ? {} : { result: null });
  if (ok) void syncNow({ tapped: true });
  return ok;
}

/** The record can't be opened: replace it with what's on this device. */
export const replaceSynced = (): Promise<void> =>
  during((pubkey) => replaceCookingRecord(cookingItems, pubkey));

type Page = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
};

/** Runs until the returned function is called. */
export function startCookingSync(page: Page): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lookedAt = 0;
  let started = false;

  const sync = () => {
    clearTimeout(timer);
    lookedAt = Date.now();
    void syncNow();
  };
  const changed = () => {
    if (!started || writing) return;
    const pubkey = account();
    if (look(pubkey).mode !== 'on') return;
    const unsent = () => {
      const found = readSync(storage(), pubkey);
      return found.status === 'ok' ? JSON.stringify(found.stored.state.unsent) : '';
    };
    const [before, dates] = [unsent(), datesOf(pubkey)];
    try {
      noteNow(cookingItems, pubkey);
    } catch {
      // It can't be read or stored now. The next sync says so.
      return;
    }
    // What a sync wrote here isn't a change.
    if (unsent() === before && datesOf(pubkey) === dates) return;
    clearTimeout(timer);
    timer = setTimeout(sync, SAVE_AFTER_MS);
  };
  const back = () => {
    if (page.document?.visibilityState === 'hidden') return;
    if (Date.now() - lookedAt >= LOOK_AGAIN_MS) sync();
  };
  const otherTab = (e: Event) => {
    const { key } = e as StorageEvent;
    const pubkey = account();
    if (key === null || key === cookingSyncStorageKey(pubkey)) refresh(pubkey);
  };

  const stops = [
    userPublickey.subscribe(() => {
      clearTimeout(timer);
      if (account()) sync();
    }),
    savedKitchenProfile.subscribe(changed),
    kitchenProfileMeta.subscribe(changed),
    keepers.subscribe(changed),
    autoMemorySetting.subscribe(changed)
  ];
  started = true;
  // A login that was locked with a passkey is unlocked: the account stays the same.
  let stopped = false;
  void import('$lib/authManager').then(async ({ whenAuthManagerCreated }) => {
    const manager = await whenAuthManagerCreated();
    if (stopped) return;
    stops.push(
      manager.subscribe(({ isAuthenticated, publicKey }) => {
        const { result } = get(view);
        if (isAuthenticated && publicKey === account() && result?.problem === 'account') sync();
      })
    );
  });
  page.addEventListener('online', sync);
  page.addEventListener('storage', otherTab);
  page.document?.addEventListener('visibilitychange', back);
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const stop of stops) stop();
    page.removeEventListener('online', sync);
    page.removeEventListener('storage', otherTab);
    page.document?.removeEventListener('visibilitychange', back);
  };
}

/** The dates of what's here: a second change to one item only shows there. */
function datesOf(pubkey: string): string {
  const found = readSync(storage(), pubkey);
  if (found.status !== 'ok') return '';
  const { fields, favorites, autoMemory } = found.stored.state;
  return JSON.stringify([
    autoMemory?.at,
    ...[fields, favorites].map((of) => Object.entries(of).map(([key, item]) => [key, item.at]))
  ]);
}
