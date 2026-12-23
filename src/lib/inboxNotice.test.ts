import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>({}), userPublickey: writable('me') };
});

import { APP_BANNER_DOCK_OWNER } from './appBanner';
import { PROMO_BAR_DOCK_OWNER } from './cookPlusPromoBar';
import { INBOX_SHUTDOWN, type InboxMove } from './inboxMove';
import {
  bottomDockHeldBy,
  bottomDockOccupiedByOther,
  setBottomDockClaim
} from './stores/bottomDock';
import {
  INBOX_NOTICE_DOCK_OWNER,
  LESS_URGENT_BARS,
  checkUntilKnown,
  dismissInboxNotice,
  inboxNotice,
  isInboxNoticeDismissed,
  type InboxNoticeInput
} from './inboxNotice';

const input = (over: Partial<InboxNoticeInput> = {}): InboxNoticeInput => ({
  move: { step: 'offer', others: false },
  pathname: '/feed',
  dismissed: false,
  dockTaken: false,
  streamDockVisible: false,
  overlayOpen: false,
  now: INBOX_SHUTDOWN - 1,
  ...over
});

describe('when the notice shows', () => {
  it('shows for a member who should move or copy, in matching words', () => {
    expect(inboxNotice(input())?.title).toBe('Your message inbox is closing');
    expect(inboxNotice(input({ move: { step: 'offer', others: true } }))?.title).toBe(
      'One of your message inboxes is closing'
    );
    expect(inboxNotice(input({ move: { step: 'offer-copy' } }))?.title).toBe(
      'Save your old messages'
    );
  });

  it('shows for nobody else, and not during or after a move', () => {
    const report = { copied: 0, tooLarge: 0, failed: 0, finished: true };
    const steps: InboxMove[] = [
      { step: 'hidden' },
      { step: 'changed' },
      { step: 'testing' },
      { step: 'saving' },
      { step: 'copying', report, moved: true },
      { step: 'done', report, moved: true }
    ];
    for (const move of steps) expect(inboxNotice(input({ move })), move.step).toBeNull();
  });

  it('stays away from Messages, sign-in and pages with a text box at the bottom', () => {
    for (const pathname of ['/messages', '/messages/x', '/groups', '/cheffy', '/login']) {
      expect(inboxNotice(input({ pathname })), pathname).toBeNull();
    }
    for (const pathname of ['/', '/recipes', '/recipe/x', '/settings', '/user/x']) {
      expect(inboxNotice(input({ pathname })), pathname).not.toBeNull();
    }
  });

  it('goes away when dismissed or covered', () => {
    expect(inboxNotice(input({ dismissed: true }))).toBeNull();
    expect(inboxNotice(input({ dockTaken: true }))).toBeNull();
    expect(inboxNotice(input({ streamDockVisible: true }))).toBeNull();
    expect(inboxNotice(input({ overlayOpen: true }))).toBeNull();
  });

  it('after the shutdown, tells only those who still list the closed relay', () => {
    const now = INBOX_SHUTDOWN;
    const alone = inboxNotice(input({ now }));
    const others = inboxNotice(input({ now, move: { step: 'offer', others: true } }));
    expect(alone?.title).toBe('Your message inbox has closed');
    expect(others?.title).toBe('One of your message inboxes has closed');
    for (const notice of [alone, others]) expect(notice?.body).not.toMatch(/old|copy|before/);
    expect(inboxNotice(input({ now, move: { step: 'offer-copy' } }))).toBeNull();
    expect(inboxNotice(input({ now, move: { step: 'hidden' } }))).toBeNull();
  });
});

it('gives way to a page’s own bar, but not to the Cook+ and app bars', () => {
  const taken = bottomDockOccupiedByOther(INBOX_NOTICE_DOCK_OWNER, LESS_URGENT_BARS);
  setBottomDockClaim(APP_BANNER_DOCK_OWNER, true);
  setBottomDockClaim(PROMO_BAR_DOCK_OWNER, true);
  setBottomDockClaim(INBOX_NOTICE_DOCK_OWNER, true);
  expect(get(taken)).toBe(false);
  expect(get(bottomDockHeldBy(INBOX_NOTICE_DOCK_OWNER))).toBe(true);
  setBottomDockClaim('page', true);
  expect(get(taken)).toBe(true);
  for (const o of ['page', APP_BANNER_DOCK_OWNER, PROMO_BAR_DOCK_OWNER, INBOX_NOTICE_DOCK_OWNER])
    setBottomDockClaim(o, false);
  expect(get(bottomDockHeldBy(INBOX_NOTICE_DOCK_OWNER))).toBe(false);
});

it('remembers a dismissal for that account only, and survives blocked storage', () => {
  const before = INBOX_SHUTDOWN - 1;
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v)
  });
  dismissInboxNotice('me', before);
  expect(isInboxNoticeDismissed('me', before)).toBe(true);
  expect(isInboxNoticeDismissed('you', before)).toBe(false);
  // Once more after the shutdown, and then not again.
  expect(isInboxNoticeDismissed('me', INBOX_SHUTDOWN)).toBe(false);
  dismissInboxNotice('me', INBOX_SHUTDOWN);
  expect(isInboxNoticeDismissed('me', INBOX_SHUTDOWN + 1e9)).toBe(true);
  const blocked = () => {
    throw new Error('blocked');
  };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
  dismissInboxNotice('me', before);
  expect(isInboxNoticeDismissed('me', before)).toBe(false);
  vi.unstubAllGlobals();
});

describe('checking until there is an answer', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('tries again after a failed read, then stops once it knows', async () => {
    const answers = [false, false, true];
    const check = vi.fn(async () => answers.shift()!);
    checkUntilKnown(check, [10, 20, 30]);
    await vi.advanceTimersByTimeAsync(9);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last wait, and stops when told to', async () => {
    const never = vi.fn(async () => false);
    checkUntilKnown(never, [10, 20]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(never).toHaveBeenCalledTimes(3);
    const stopped = vi.fn(async () => false);
    checkUntilKnown(stopped, [10])();
    await vi.advanceTimersByTimeAsync(1000);
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});
