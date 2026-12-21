/**
 * The bar on pages other than Messages telling a member that their private
 * message inbox needs moving before auth.nostr1.com shuts down. The move itself
 * is on the Messages page; this only links there.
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

const COPY: Partial<Record<InboxMove['step'], InboxNoticeCopy>> = {
  offer: {
    title: 'Your message inbox is closing',
    body: 'Move it before 7 PM US Eastern on December 22 to keep your old messages.'
  },
  'offer-copy': {
    title: 'Save your old messages',
    body: 'If you used auth.nostr1.com, copy them before 7 PM US Eastern on December 22.'
  }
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
  if (input.now >= INBOX_SHUTDOWN || input.dismissed) return null;
  // The same pages as Cheffy: not Messages, sign-in, or ones with a text box at
  // the bottom that this would cover.
  if (!isCheffyRoute(input.pathname)) return null;
  if (input.dockTaken || input.streamDockVisible || input.overlayOpen) return null;
  const copy = COPY[input.move.step];
  if (!copy) return null;
  return input.move.step === 'offer' && input.move.others
    ? { ...copy, title: 'One of your message inboxes is closing' }
    : copy;
}

// ── Dismissal: per account, on this device ──────────────────────

const dismissedKey = (pubkey: string) => `zc_inbox_notice_dismissed_${pubkey}`;

export function isInboxNoticeDismissed(pubkey: string): boolean {
  try {
    return localStorage.getItem(dismissedKey(pubkey)) !== null;
  } catch {
    return false;
  }
}

export function dismissInboxNotice(pubkey: string): void {
  try {
    localStorage.setItem(dismissedKey(pubkey), String(Date.now()));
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
