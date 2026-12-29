import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

import type { MembershipStatus } from '$lib/stores/membershipStatus';
import { clearAccountLocalStorage } from '$lib/sessionCleanup';
import {
  LIGHTNING_TERM_PREFIX,
  closeNotice,
  forgetTerm,
  isRenewNoticeRoute,
  nearTheEnd,
  readTerm,
  rememberOwnRecord,
  rememberPayment,
  renewNotice,
  termChanges,
  type LightningTerm,
  type OwnRecord
} from './renewNotice';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const END = new Date(2027, 0, 23, 12).getTime();
const signIn = (pubkey: string) => localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
    key: (i: number) => [...saved.keys()][i] ?? null,
    get length() {
      return saved.size;
    }
  });
  signIn(ME);
});

const term = (over: Partial<LightningTerm> = {}): LightningTerm => ({
  end: END,
  period: 'annual',
  closed: [],
  ...over
});
const status = (
  state: 'active' | 'inactive' | 'unknown',
  expiresAt: string | undefined = iso(END)
): MembershipStatus => ({ active: state === 'active', state, tier: 'standard', expiresAt });

describe('what the notice says', () => {
  it('uses the approved words, with Renew opening the plan they had', () => {
    expect(renewNotice(term(), status('active'), END - DAY)).toEqual({
      phase: 'ending',
      end: END,
      text: "Your Cook+ ends on January 23, 2027. It won't renew by itself.",
      href: '/membership/cook-plus-checkout?period=annual'
    });
    expect(renewNotice(term({ period: 'monthly' }), status('inactive'), END + DAY)).toEqual({
      phase: 'ended',
      end: END,
      text: 'Your Cook+ ended on January 23, 2027.',
      href: '/membership/cook-plus-checkout?period=monthly'
    });
  });
});

describe('when it shows', () => {
  it('starts 7 days before the end, and stays after it', () => {
    expect(renewNotice(term(), status('active'), END - 7 * DAY - 1)).toBeNull();
    expect(renewNotice(term(), status('active'), END - 7 * DAY)?.phase).toBe('ending');
    expect(renewNotice(term(), status('active'), END - 1)?.phase).toBe('ending');
    expect(renewNotice(term(), status('inactive'), END)?.phase).toBe('ended');
    expect(renewNotice(term(), status('inactive'), END + 200 * DAY)?.phase).toBe('ended');
  });

  it('waits for the server to agree', () => {
    for (const now of [END - DAY, END + DAY]) {
      expect(renewNotice(term(), undefined, now)).toBeNull();
      expect(renewNotice(term(), status('unknown'), now)).toBeNull();
      expect(renewNotice(null, status('active'), now)).toBeNull();
    }
    // Refunded early, and renewed in another browser.
    expect(renewNotice(term(), status('inactive'), END - DAY)).toBeNull();
    expect(renewNotice(term(), status('active'), END + DAY)).toBeNull();
  });

  it('is gone once they have renewed in another browser, also before the old end', () => {
    expect(renewNotice(term(), status('active', iso(END + 365 * DAY)), END - DAY)).toBeNull();
    expect(renewNotice(term(), status('inactive', iso(END + 30 * DAY)), END + 40 * DAY)).toBeNull();
  });

  it('never shows for one that was stopped early, after its old end', () => {
    expect(
      renewNotice(term(), { ...status('inactive'), status: 'cancelled' }, END + DAY)
    ).toBeNull();
    expect(
      renewNotice(term(), { ...status('inactive'), status: 'expired' }, END + DAY)?.phase
    ).toBe('ended');
  });

  it("doesn't need the public answer to have a date", () => {
    const { expiresAt: _, ...noDate } = status('active');
    expect(renewNotice(term(), noDate, END - DAY)?.phase).toBe('ending');
  });

  it('asks for the public status only near the end', () => {
    expect(nearTheEnd(null, END)).toBe(false);
    expect(nearTheEnd(term(), END - 8 * DAY)).toBe(false);
    expect(nearTheEnd(term(), END - 7 * DAY)).toBe(true);
    expect(nearTheEnd(term(), END + DAY)).toBe(true);
  });

  it('stays off checkout and pages with a text box at the bottom', () => {
    for (const path of [
      '/membership/cook-plus-checkout',
      '/membership/confirmation',
      '/messages',
      '/login'
    ])
      expect(isRenewNoticeRoute(path), path).toBe(false);
    for (const path of ['/membership', '/feed', '/recipe/x', '/settings'])
      expect(isRenewNoticeRoute(path), path).toBe(true);
  });
});

describe('closing it', () => {
  it('hides that notice only, for that end date only', () => {
    rememberPayment({ pubkey: ME, product: 'cook', period: 'monthly' }, iso(END));
    closeNotice(ME, 'ending', END);
    expect(renewNotice(readTerm(ME), status('active'), END - DAY)).toBeNull();
    expect(renewNotice(readTerm(ME), status('inactive'), END + DAY)?.phase).toBe('ended');
    closeNotice(ME, 'ended', END);
    expect(renewNotice(readTerm(ME), status('inactive'), END + DAY)).toBeNull();

    // Opening Settings again doesn't bring it back. Renewing starts afresh.
    rememberOwnRecord(ME, own(), END - DAY);
    expect(readTerm(ME)?.closed).toEqual(['ending', 'ended']);
    rememberPayment({ pubkey: ME, product: 'cook', period: 'monthly' }, iso(END + 30 * DAY));
    expect(readTerm(ME)?.closed).toEqual([]);
  });

  it("in an old tab after renewing in another leaves the next one's notices alone", () => {
    rememberPayment({ pubkey: ME, product: 'cook', period: 'monthly' }, iso(END + 30 * DAY));
    const before = get(termChanges);
    closeNotice(ME, 'ending', END);
    expect(readTerm(ME)?.closed).toEqual([]);
    // The old tab reads the new date, so its notice goes.
    expect(get(termChanges)).toBeGreaterThan(before);
  });
});

function own(over: OwnRecord = {}, member: OwnRecord['member'] = {}): OwnRecord {
  return {
    owner: true,
    isActive: true,
    ...over,
    member: {
      tier: 'standard',
      payment_method: 'lightning_strike',
      subscription_start: iso(END - 365 * DAY),
      subscription_end: iso(END),
      ...member
    }
  };
}

describe('what this browser keeps', () => {
  it('a Cook+ payment by Lightning, for that account', () => {
    const before = get(termChanges);
    rememberPayment({ pubkey: ME.toUpperCase(), product: 'cook', period: 'monthly' }, iso(END));
    expect(readTerm(ME)).toEqual(term({ period: 'monthly' }));
    expect(readTerm(OTHER)).toBeNull();
    expect(get(termChanges)).toBeGreaterThan(before);
  });

  it('nothing after buying a Founders seat, Pro Kitchen, or without an end date', () => {
    for (const [product, end] of [
      ['genesis', iso(END)],
      ['pro', iso(END)],
      ['cook', undefined]
    ] as const) {
      rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
      rememberPayment({ pubkey: ME, product }, end);
      expect(readTerm(ME), product).toBeNull();
    }
  });

  it('what Settings hears, with the plan worked out from its length', () => {
    rememberOwnRecord(ME, own(), END - DAY);
    expect(readTerm(ME)).toEqual(term());
    signIn(OTHER);
    rememberOwnRecord(OTHER, own({}, { subscription_start: iso(END - 31 * DAY) }), END - DAY);
    expect(readTerm(OTHER)?.period).toBe('monthly');
  });

  it('the plan they paid for, over one worked out in Settings', () => {
    rememberPayment({ pubkey: ME, product: 'cook', period: 'monthly' }, iso(END));
    rememberOwnRecord(ME, own(), END - DAY);
    expect(readTerm(ME)?.period).toBe('monthly');
  });

  it('a membership that has already ended', () => {
    rememberOwnRecord(ME, own({ isActive: false }), END + DAY);
    expect(readTerm(ME)?.end).toBe(END);
  });

  it('nothing for one stopped early, also when Settings is opened after its old end', () => {
    rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
    rememberOwnRecord(ME, own({ isActive: false }, { status: 'cancelled' }), END + DAY);
    expect(readTerm(ME)).toBeNull();
  });

  it('nothing when the answer comes after they signed out or switched account', () => {
    rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
    localStorage.removeItem('nostrcooking_loggedInPublicKey');
    clearAccountLocalStorage();
    for (const current of [null, OTHER]) {
      if (current) signIn(current);
      rememberOwnRecord(ME, own(), END - DAY);
      rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
      expect(localStorage.getItem(LIGHTNING_TERM_PREFIX + ME), String(current)).toBeNull();
    }
  });

  it('nothing for card members, Founders, Pro Kitchen, or one stopped early', () => {
    const others: OwnRecord[] = [
      own({}, { payment_method: 'stripe' }),
      own({}, { payment_method: null }),
      own({}, { tier: 'founders' }),
      own({}, { tier: 'lifetime' }),
      own({}, { tier: 'pro_kitchen' }),
      own({}, { subscription_end: undefined }),
      own({ isActive: false }),
      { owner: true }
    ];
    for (const record of others) {
      rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
      rememberOwnRecord(ME, record, END - DAY);
      expect(readTerm(ME), JSON.stringify(record)).toBeNull();
    }
  });

  it('what it had, when Settings could only get the public answer', () => {
    rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
    rememberOwnRecord(ME, { isActive: true, member: { tier: 'standard' } }, END - DAY);
    expect(readTerm(ME)?.end).toBe(END);
  });

  it('nothing after signing out or paying by card', () => {
    rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
    clearAccountLocalStorage();
    expect(localStorage.getItem(LIGHTNING_TERM_PREFIX + ME)).toBeNull();
    rememberPayment({ pubkey: ME, product: 'cook' }, iso(END));
    const before = get(termChanges);
    forgetTerm(ME);
    expect(readTerm(ME)).toBeNull();
    expect(get(termChanges)).toBeGreaterThan(before);
  });

  it('copes with a damaged or blocked store', () => {
    localStorage.setItem(LIGHTNING_TERM_PREFIX + ME, '{oops');
    expect(readTerm(ME)).toBeNull();
    localStorage.setItem(LIGHTNING_TERM_PREFIX + ME, '{"end":"soon"}');
    expect(readTerm(ME)).toBeNull();
    vi.stubGlobal('localStorage', undefined);
    expect(() => rememberPayment({ pubkey: ME, product: 'cook' }, iso(END))).not.toThrow();
    expect(readTerm(ME)).toBeNull();
  });
});
