import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../test/rateDatabase';
import {
  getCreditBalance,
  holdCredit,
  useCredit,
  releaseCredit,
  storeCreditInvoice,
  getCreditInvoice,
  creditInvoicePaid,
  NOTE_REVIEW_CREDIT_SATS,
  NOTE_REVIEW_CREDIT_BTC,
  __resetNoteReviewCreditsForTests,
  type CreditKV
} from './noteReviewCredits.server';

const PK = 'A'.repeat(64); // uppercase on purpose — keys must normalize
const OTHER = 'b'.repeat(64);

function fakeKV(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get: async (k: string) => map.get(k) ?? null,
    put: async (k: string, v: string) => void map.set(k, v)
  };
}
const oldBalance = (n: string) => fakeKV({ [`credit:note-review:${PK.toLowerCase()}`]: n });
const times = <T>(n: number, fn: (i: number) => Promise<T>) =>
  Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

let db: ReturnType<typeof createRateDatabase>;
beforeEach(() => {
  __resetNoteReviewCreditsForTests();
  db = createRateDatabase();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-19T10:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('price constants', () => {
  it('21 sats, BTC-denominated at 8 decimals', () => {
    expect(NOTE_REVIEW_CREDIT_SATS).toBe(21);
    expect(NOTE_REVIEW_CREDIT_BTC).toBe('0.00000021');
    expect(Math.round(Number(NOTE_REVIEW_CREDIT_BTC) * 1e8)).toBe(21);
  });
});

describe('buying', () => {
  it('one payment adds one credit, also when it is checked 50 times at once', async () => {
    const results = await times(50, () => creditInvoicePaid(db, undefined, 'rr-1', PK));
    expect(results.filter((r) => r.credited).length).toBe(1);
    expect(await creditInvoicePaid(db, undefined, 'rr-1', PK)).toEqual({
      credited: false,
      balance: 1
    });
    expect(await creditInvoicePaid(db, undefined, 'rr-2', PK)).toEqual({
      credited: true,
      balance: 2
    });
  });

  it('does not give a used credit back when its payment is checked again', async () => {
    await creditInvoicePaid(db, undefined, 'rr-1', PK);
    await useCredit(db, (await holdCredit(db, PK))!);
    expect(await creditInvoicePaid(db, undefined, 'rr-1', PK)).toEqual({
      credited: false,
      balance: 0
    });
  });

  it('keeps each member apart, whatever the case of the pubkey', async () => {
    await creditInvoicePaid(db, undefined, 'rr-1', PK.toLowerCase());
    expect(await getCreditBalance(db, undefined, PK.toUpperCase())).toBe(1);
    expect(await getCreditBalance(db, undefined, OTHER)).toBe(0);
    expect(await holdCredit(db, OTHER)).toBeNull();
  });

  it('stores invoice metadata bound to the lowercased pubkey', async () => {
    for (const kv of [fakeKV(), undefined] as CreditKV[]) {
      await storeCreditInvoice(kv, 'rr-9', PK, 1_800_000_000_000);
      expect(await getCreditInvoice(kv, 'rr-9')).toMatchObject({
        pubkey: PK.toLowerCase(),
        receiveRequestId: 'rr-9',
        expiresAt: 1_800_000_000_000
      });
      expect(await getCreditInvoice(kv, 'rr-unknown')).toBeNull();
    }
  });
});

describe('using', () => {
  it('three credits hold for exactly three of 50 drafts started together', async () => {
    for (const id of ['a', 'b', 'c']) await creditInvoicePaid(db, undefined, id, PK);
    const held = (await times(50, () => holdCredit(db, PK))).filter((c) => c !== null);
    expect(held.map((c) => c!.id).sort()).toEqual(['a', 'b', 'c']);
    expect(await getCreditBalance(db, undefined, PK)).toBe(0);
  });

  it('a used credit never comes back, a released one does', async () => {
    await creditInvoicePaid(db, undefined, 'a', PK);
    const first = (await holdCredit(db, PK))!;
    await releaseCredit(db, first);
    expect(await getCreditBalance(db, undefined, PK)).toBe(1);
    const second = (await holdCredit(db, PK))!;
    await useCredit(db, second);
    await releaseCredit(db, second);
    vi.setSystemTime(Date.parse('2027-01-19T10:00:00Z'));
    expect(await getCreditBalance(db, undefined, PK)).toBe(0);
    expect(await holdCredit(db, PK)).toBeNull();
  });

  it('a credit nobody gave back is free after five minutes, and the old hold is void', async () => {
    await creditInvoicePaid(db, undefined, 'a', PK);
    const lost = (await holdCredit(db, PK))!;
    vi.setSystemTime(Date.parse('2026-12-19T10:04:59Z'));
    expect(await holdCredit(db, PK)).toBeNull();
    vi.setSystemTime(Date.parse('2026-12-19T10:05:00Z'));
    const next = (await holdCredit(db, PK))!;
    await releaseCredit(db, lost);
    await useCredit(db, lost);
    expect(await getCreditBalance(db, undefined, PK)).toBe(0);
    await releaseCredit(db, next);
    expect(await getCreditBalance(db, undefined, PK)).toBe(1);
  });

  it('throws without a database instead of guessing', async () => {
    await expect(getCreditBalance(undefined, undefined, PK)).rejects.toThrow();
    await expect(holdCredit(undefined, PK)).rejects.toThrow();
  });
});

describe('credits bought before they were rows', () => {
  it('are all there, once, however often they are copied', async () => {
    const kv = oldBalance('3');
    const before = [...kv.map];
    expect(await times(20, () => getCreditBalance(db, kv, PK))).toEqual(Array(20).fill(3));
    await useCredit(db, (await holdCredit(db, PK))!);
    expect(await getCreditBalance(db, kv, PK)).toBe(2);
    expect([...kv.map]).toEqual(before);
    expect(await getCreditBalance(db, kv, OTHER)).toBe(0);
  });

  it('add to new ones, and a payment already in the old balance adds nothing', async () => {
    const kv = oldBalance('1');
    kv.map.set('nrcredit:done:rr-old', '1');
    expect(await creditInvoicePaid(db, kv, 'rr-old', PK)).toEqual({ credited: false, balance: 1 });
    expect(await creditInvoicePaid(db, kv, 'rr-new', PK)).toEqual({ credited: true, balance: 2 });
  });

  it('an empty or unreadable balance copies nothing', async () => {
    for (const value of ['0', '-2', 'not-a-number', '0.5'])
      expect(await getCreditBalance(db, oldBalance(value), PK)).toBe(0);
  });
});
