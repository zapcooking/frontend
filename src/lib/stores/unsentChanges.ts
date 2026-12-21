/**
 * What the My Kitchen stores share for changes no relay has yet: putting back what
 * was kept in this browser, trying again by themselves, saving when the page is
 * hidden, and the short status. Each store keeps its own rules for saving.
 */
import { get, writable, type Readable } from 'svelte/store';
import { browser } from '$app/environment';
import { whenAuthManagerCreated, type AuthManager } from '$lib/authManager';
import type { Copy, KeptTab } from '$lib/keptChanges';
import { userPublickey } from '$lib/nostr';

/** What has changes no relay has confirmed, for the status shown while scrolling. */
export interface SaveStatus {
  /** Waiting to save, or saving. */
  saving: string[];
  /** The last save failed, or the cook has to choose. Sending again by itself doesn't change this. */
  failed: string[];
  /** Set for a moment once a relay has confirmed every change: what was saved last. */
  saved: string | null;
}

/** How long "Saved" shows. */
const SAVED_MS = 2000;
/** Waits before sending again when no relay answered or took a save. */
const RESEND_MS = [5000, 15000, 30000, 60000, 120000];
/** Loading doesn't wait longer than this for the browser's storage. */
const PUT_BACK_MS = 3000;
/** After this, Try again signs a save again: a relay may not want one that old. */
export const SIGNED_KEPT_MS = 600_000;

export function createSaveStatus() {
  const status = writable<SaveStatus>({ saving: [], failed: [], saved: null });
  let timer: ReturnType<typeof setTimeout> | undefined;

  return {
    subscribe: status.subscribe as Readable<SaveStatus>['subscribe'],

    show(unsaved: string[], hasFailed: (id: string) => boolean, justSaved: string | null): void {
      const failed = unsaved.filter(hasFailed);
      const saving = unsaved.filter((id) => !failed.includes(id));
      if (unsaved.length || justSaved) clearTimeout(timer);
      const now = get(status);
      const saved = unsaved.length ? null : (justSaved ?? now.saved);
      const same =
        now.saved === saved && `${now.saving}` === `${saving}` && `${now.failed}` === `${failed}`;
      if (!same) status.set({ saving, failed, saved });
      if (saved && justSaved) {
        timer = setTimeout(() => status.update((s) => ({ ...s, saved: null })), SAVED_MS);
      }
    },

    clear(): void {
      clearTimeout(timer);
      status.set({ saving: [], failed: [], saved: null });
    }
  };
}

/** Relays can be connected and still too slow, so don't count on a reconnect. */
export function createResends(send: (id: string) => unknown) {
  /** The next of RESEND_MS, and how many have been used. */
  const resends = new Map<string, { timer?: ReturnType<typeof setTimeout>; tries: number }>();
  const pause = (id: string) => clearTimeout(resends.get(id)?.timer);

  return {
    later(id: string): void {
      const tries = resends.get(id)?.tries ?? 0;
      pause(id);
      if (tries >= RESEND_MS.length) return;
      const timer = setTimeout(() => void send(id), RESEND_MS[tries]);
      resends.set(id, { timer, tries: tries + 1 });
    },
    /** It's being sent now. If that fails too, the next wait is longer. */
    pause,
    stop(id: string): void {
      pause(id);
      resends.delete(id);
    },
    clear(): void {
      for (const id of resends.keys()) pause(id);
      resends.clear();
    }
  };
}

/** The page may still be getting its session back. `$userPublickey` is there before that. */
export async function whenSessionRestored(): Promise<AuthManager> {
  const auth = await whenAuthManagerCreated();
  await auth.whenRestored();
  return auth;
}
/** Not so for a locked passkey session, though `$userPublickey` is set. */
export function isSignedIn(auth: AuthManager): boolean {
  const { isAuthenticated, publicKey } = auth.getState();
  return isAuthenticated && publicKey === get(userPublickey);
}

/** Puts back what closed tabs kept for this account, once it's signed in. */
export function createPutBack<T>(kept: () => KeptTab<T>, putBack: (copy: Copy<T>) => void) {
  let started: Promise<void> | null = null;
  let stopWaiting: (() => void) | null = null;
  /** Goes up when the account changes, so what's under way for the last one is dropped. */
  let run = 0;

  return {
    /**
     * Resolves when it's on screen, so it's there before anything loads. Sending comes
     * after that. Does nothing the second time.
     */
    start(): Promise<void> {
      if (!browser || !get(userPublickey)) return Promise.resolve();
      if (started) return started;
      const startedIn = run;
      const pickUp = () =>
        kept().pickUp((copies) => {
          if (startedIn === run) copies.forEach(putBack);
        });
      const failed = (error: unknown) =>
        console.warn('[UnsentChanges] Could not read kept changes:', error);
      const pickedUp = kept()
        .anyElsewhere()
        .then(async (any) => {
          // Nothing to put back, so nothing to wait for.
          if (!any) return;
          const auth = await whenSessionRestored();
          if (startedIn !== run) return;
          if (isSignedIn(auth)) return pickUp();
          // Locked, or its signer isn't back: nothing is opened or shown until it is.
          const stop = auth.subscribe(() => {
            if (startedIn !== run || !isSignedIn(auth)) return;
            stopWaiting?.();
            pickUp().catch(failed);
          });
          stopWaiting = () => {
            stop();
            stopWaiting = null;
          };
        })
        .catch(failed);
      const longEnough = new Promise<void>((resolve) => setTimeout(resolve, PUT_BACK_MS));
      return (started = Promise.race([pickedUp, longEnough]));
    },
    clear(): void {
      run += 1;
      stopWaiting?.();
      started = null;
    }
  };
}

/** Listens for the page being left or shown again. The result stops that. */
export function watchPage(on: {
  /** Switching tab, locking the phone or closing the page. */
  hidden: () => void;
  /** The page is closing, or the browser is putting it aside. */
  closing: () => void;
  /** Back, to a page the browser had put aside. */
  broughtBack: () => void;
  /** The cook is back at this tab or window. */
  looking: () => void;
  online: () => void;
}): () => void {
  if (typeof document === 'undefined') return () => {};
  const [doc, page] = [document, window];
  const changed = () => (doc.visibilityState === 'hidden' ? on.hidden() : on.looking());
  const focused = () => {
    if (doc.visibilityState !== 'hidden') on.looking();
  };
  const shown = ({ persisted }: PageTransitionEvent) => {
    if (persisted) on.broughtBack();
  };
  doc.addEventListener('visibilitychange', changed);
  page.addEventListener('pagehide', on.closing);
  page.addEventListener('pageshow', shown);
  page.addEventListener('focus', focused);
  page.addEventListener('online', on.online);
  return () => {
    doc.removeEventListener('visibilitychange', changed);
    page.removeEventListener('pagehide', on.closing);
    page.removeEventListener('pageshow', shown);
    page.removeEventListener('focus', focused);
    page.removeEventListener('online', on.online);
  };
}
