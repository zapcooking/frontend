/**
 * When another tab signs in to a different account, this one is out of date.
 *
 * Every tab shares the browser's storage and, with an extension, its signer. A
 * tab left open as the old account would go on asking that signer to encrypt
 * and sign as someone it has moved on from. So it stops: nothing is encrypted,
 * decrypted or signed here until it's reloaded or signed in to again.
 *
 * Signing out in another tab doesn't count, only signing in as someone else.
 */
import { readonly, writable } from 'svelte/store';

const SIGNED_IN_KEY = 'nostrcooking_loggedInPublicKey';

let mine = '';
let taken = '';
const store = writable('');

/** The account another tab signed in to since this one did, or ''. */
export const otherTabAccount = readonly(store);

function set(pubkey: string): void {
  taken = pubkey;
  store.set(pubkey);
}

/** This tab signed in as `pubkey`, or signed out with ''. */
export function noteTabAccount(pubkey: string): void {
  mine = pubkey;
  set('');
}

export const isOutOfDate = (): boolean => taken !== '';

export function assertNotOutOfDate(): void {
  if (taken) throw new Error('Another account signed in, in a different tab');
}

/** For work that waits on the signer: is this tab still signed in as `pubkey`? */
export function assertStillSignedInAs(pubkey: string): void {
  assertNotOutOfDate();
  if (mine && mine !== pubkey) throw new Error('The signed-in account changed');
}

/**
 * For work that can wait while this tab is stopped, like opening a message that
 * arrived. True once it carries on as the same account (at once, if it isn't
 * stopped), false if someone else signed in here instead.
 */
export function whenNotOutOfDate(): Promise<boolean> {
  if (!taken) return Promise.resolve(true);
  const waiting = mine;
  return new Promise((resolve) => {
    let stop = () => {};
    stop = store.subscribe((other) => {
      if (other) return;
      stop();
      resolve(mine === waiting);
    });
  });
}

/** Browsers send `storage` only to the other tabs, never to the one that changed it. */
export function watchOtherTabs(target: Pick<Window, 'addEventListener'>): void {
  target.addEventListener?.('storage', (e) => {
    if (e.key !== SIGNED_IN_KEY || !e.newValue || !mine) return;
    set(e.newValue === mine ? '' : e.newValue);
  });
}

/**
 * After a slow restore: `storage` events are ignored until this tab has an account,
 * so one that came meanwhile was missed. Not for a sign-in, which stores it last.
 */
export function checkStoredAccount(): void {
  const stored = localStorage.getItem(SIGNED_IN_KEY);
  if (mine && stored && stored !== mine) set(stored);
}

type Signs = { sign?: (event: never) => Promise<string> };
const guarded = new WeakSet<object>();

/** Have `signer` refuse to sign while this tab is out of date. */
export function guardSigner(signer: unknown): void {
  const s = signer as Signs | null | undefined;
  if (!s || typeof s.sign !== 'function' || guarded.has(s)) return;
  guarded.add(s);
  const sign = s.sign.bind(s);
  s.sign = async (event) => {
    assertNotOutOfDate();
    return sign(event);
  };
}
