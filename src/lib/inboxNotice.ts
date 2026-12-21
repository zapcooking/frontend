/**
 * The bar on pages other than Messages telling a member that their private
 * message inbox, auth.nostr1.com, is closing or has closed. The move itself is
 * on the Messages page; this only links there.
 *
 * It stays after the shutdown: until the member's list changes, other people's
 * apps keep sending to the dead relay, and nothing else would tell them.
 *
 * It never logs in to a relay or asks the signer for anything: `checkInbox`
 * reads the member's public inbox list over plain connections.
 */

import { isCheffyRoute } from '$lib/cheffyRoutes';
import { INBOX_SHUTDOWN, type InboxMove } from '$lib/inboxMove';
import { APP_BANNER_DOCK_OWNER } from '$lib/appBanner';
import { PROMO_BAR_DOCK_OWNER } from '$lib/cookPlusPromoBar';

/** Name under which the notice claims the bottom dock (see $lib/stores/bottomDock). */
export const INBOX_NOTICE_DOCK_OWNER = 'inbox-notice';

/** Bars that give way to this one. It gives way to every other bar. */
export const LESS_URGENT_BARS = [APP_BANNER_DOCK_OWNER, PROMO_BAR_DOCK_OWNER];

export interface InboxNoticeCopy {
  title: string;
  body: string;
}

const COPY: Record<'offer' | 'offer-copy', InboxNoticeCopy> = {
  offer: {
    title: 'Your message inbox is closing',
    body: 'Move it before 7 PM US Eastern on December 22 to keep getting messages and save your old ones.'
  },
  'offer-copy': {
    title: 'Save your old messages',
    body: 'If you used auth.nostr1.com, copy them before 7 PM US Eastern on December 22.'
  }
};

/** After the shutdown there's nothing left to copy, only the setting to change. */
const CLOSED_COPY: InboxNoticeCopy = {
  title: 'Your message inbox has closed',
  body: 'Set up a new one so people can reach you.'
};

export interface InboxNoticeInput {
  move: InboxMove;
  pathname: string;
  dismissed: boolean;
  /** A page's own bar holds the bottom of the screen. */
  dockTaken: boolean;
  streamDockVisible: boolean;
  overlayOpen: boolean;
  now: number;
}

/** What to show right now, or null. */
export function inboxNotice(input: InboxNoticeInput): InboxNoticeCopy | null {
  if (input.dismissed) return null;
  // The same pages as Cheffy: not Messages, sign-in, or ones with a text box at
  // the bottom that this would cover.
  if (!isCheffyRoute(input.pathname)) return null;
  if (input.dockTaken || input.streamDockVisible || input.overlayOpen) return null;
  const closed = input.now >= INBOX_SHUTDOWN;
  if (input.move.step === 'offer' && input.move.others) {
    return closed
      ? { ...CLOSED_COPY, title: 'One of your message inboxes has closed' }
      : { ...COPY.offer, title: 'One of your message inboxes is closing' };
  }
  if (closed) return input.move.step === 'offer' ? CLOSED_COPY : null;
  return input.move.step === 'offer' || input.move.step === 'offer-copy'
    ? COPY[input.move.step]
    : null;
}

// ── Dismissal: per account, on this device ──────────────────────

/** One dismissal before the shutdown and one after, so everyone hears that it closed. */
const dismissedKey = (pubkey: string, now: number) =>
  `zc_inbox_notice_${now >= INBOX_SHUTDOWN ? 'closed_' : ''}dismissed_${pubkey}`;

export function isInboxNoticeDismissed(pubkey: string, now: number): boolean {
  try {
    return localStorage.getItem(dismissedKey(pubkey, now)) !== null;
  } catch {
    return false;
  }
}

export function dismissInboxNotice(pubkey: string, now: number): void {
  try {
    localStorage.setItem(dismissedKey(pubkey, now), String(now));
  } catch {
    /* private browsing: the component still hides it until a reload */
  }
}

// ── Finding out ─────────────────────────────────────────────────

const RETRY_MS = [15_000, 60_000, 300_000];

/**
 * Run `check` until it gets an answer. Without this, one bad connection would
 * hide the notice until the member opened Messages by themselves.
 */
export function checkUntilKnown(check: () => Promise<boolean>, waits = RETRY_MS): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (n: number) => {
    const known = await check().catch(() => false);
    if (known || stopped || n >= waits.length) return;
    timer = setTimeout(() => void attempt(n + 1), waits[n]);
  };
  void attempt(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
