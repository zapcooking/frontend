/** What a member reads about Spark payments that were converted between bitcoin and dollars. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});

import { activityStatus, conversionNote, formatActivityAmount, formatAsset, swapTitle } from './activity';
import { mapSparkPayment } from './walletManager';

const usd = (n: number, fee = 0) => ({
  asset: { identifier: 'usdb-token', ticker: 'USDB', decimals: 6 },
  amount: BigInt(n),
  fee: BigInt(fee)
});
const btc = (n: number) => ({ asset: { ticker: 'BTC', decimals: 0 }, amount: BigInt(n), fee: 0n });
const conversion = (from: object, to: object, status = 'completed') => ({ status, conversions: [{ status, from, to }] });
const map = (paymentType: string, method: string, amount: number, conversionDetails?: object, more: object = {}) =>
  mapSparkPayment({ id: 'x', paymentType, method, amount: BigInt(amount), fees: 0n, timestamp: 1, status: 'completed', conversionDetails, ...more });
const read = (tx: ReturnType<typeof map>) => ({
  own: !!tx.conversion?.own,
  amount: formatActivityAmount(tx),
  note: conversionNote(tx),
  status: activityStatus(tx)?.text
});

describe('paid by, or to, someone else', () => {
  for (const method of ['lightning', 'spark', 'deposit'])
    it(`received by ${method} and turned into dollars`, () =>
      expect(read(map('receive', method, 23914, conversion(btc(23914), usd(21_500_000))))).toEqual({
        own: false, amount: '$21.50 USDB', note: 'Converted from 23,914 sats', status: undefined
      }));
  for (const method of ['lightning', 'spark', 'withdraw'])
    it(`sent by ${method} from dollars`, () =>
      expect(read(map('send', method, 5000, conversion(usd(4_520_000), btc(5000))))).toEqual({
        own: false, amount: '5,000 sats', note: 'Paid with $4.52 USDB', status: undefined
      }));
  it('plain dollars have nothing to explain', () =>
    expect(read(map('receive', 'token', 3_000_000, undefined, {
      details: { type: 'token', metadata: { ticker: 'USDB', decimals: 6 } }
    }))).toEqual({ own: false, amount: '$3.00 USDB', note: '', status: undefined }));
});

describe('a swap in the wallet', () => {
  it('names both sides and both amounts', () => {
    const there = map('receive', 'token', 45_000_000, conversion(btc(50000), usd(45_000_000, 50_000)));
    expect(read(there)).toEqual({ own: true, amount: '$45.00 USDB', note: 'From 50,000 sats', status: undefined });
    expect(swapTitle(there.conversion!)).toBe('Bitcoin to USDB');
    expect(there.conversion!.fees.map(formatAsset)).toEqual(['$0.05 USDB']);
    const back = map('receive', 'spark', 20339, conversion(usd(18_200_000), btc(20339)));
    expect(read(back)).toEqual({ own: true, amount: '20,339 sats', note: 'From $18.20 USDB', status: undefined });
    expect(swapTitle(back.conversion!)).toBe('USDB to Bitcoin');
  });
  it('its outgoing half, listed by itself, is not a payment to someone', () => {
    expect(map('send', 'spark', 50000, conversion(btc(50000), usd(45_000_000))).conversion?.own).toBe(true);
    const details = { type: 'token', metadata: { ticker: 'USDB', decimals: 6 }, conversionInfo: { type: 'amm', status: 'completed' } };
    const half = map('send', 'token', 45_000_000, undefined, { details });
    expect(half.conversion?.own).toBe(true);
    expect(swapTitle(half.conversion!)).toBe('Converted');
  });
  it('a payment to another chain is not a swap', () =>
    expect(map('send', 'token', 1, undefined, {
      details: { type: 'token', metadata: { ticker: 'USDB', decimals: 6 }, conversionInfo: { type: 'orchestra', status: 'completed' } }
    }).conversion).toBeUndefined());
});

describe('a conversion that did not go through is never shown as done', () => {
  const received = (status: string) => read(map('receive', 'lightning', 10000, conversion(btc(10000), usd(9_000_000), status)));
  for (const [status, says] of [
    ['pending', 'Converting to USDB...'],
    ['failed', 'Conversion failed'],
    ['refundNeeded', 'Conversion failed, refund pending'],
    ['refunded', 'Not converted, refunded to this wallet']
  ])
    it(`received, ${status}: shows the sats that came in`, () =>
      expect(received(status)).toEqual({ own: false, amount: '10,000 sats', note: '', status: says }));
  for (const [status, payment, says] of [
    ['pending', 'pending', 'Sending payment...'],
    ['refundNeeded', 'failed', 'Failed, refund pending'],
    ['refunded', 'failed', 'Failed, refunded']
  ])
    it(`sent, ${status}`, () =>
      expect(read(map('send', 'lightning', 5000, conversion(usd(4_520_000), btc(5000), status), { status: payment }))).toEqual({
        own: false, amount: '5,000 sats', note: '', status: says
      }));
  it('a swap shows what went in', () =>
    expect(read(map('receive', 'token', 9_000_000, conversion(btc(10000), usd(9_000_000), 'failed')))).toEqual({
      own: true, amount: '10,000 sats', note: '', status: 'Conversion failed'
    }));
});

it('hides every amount when they are hidden', () => {
  expect(conversionNote(map('receive', 'lightning', 1, conversion(btc(10000), usd(9))), false)).toBe('Converted from Bitcoin');
  expect(conversionNote(map('send', 'lightning', 1, conversion(usd(9), btc(10000))), false)).toBe('Paid with USDB');
  expect(conversionNote(map('receive', 'token', 1, conversion(btc(10000), usd(9))), false)).toBe('');
});

it('a tiny fee is not zero', () =>
  expect(formatAsset({ ticker: 'USDB', amount: '4000', decimals: 6 })).toBe('under $0.01 USDB'));

it("keeps Spark's own id apart from a payment hash", () => {
  expect(map('send', 'spark', 1)).toMatchObject({ via: 'spark', paymentHash: undefined });
  expect(map('send', 'lightning', 1, undefined, { details: { type: 'lightning', htlcDetails: { paymentHash: 'cd' } } })).toMatchObject({
    id: 'x', via: 'lightning', paymentHash: 'cd'
  });
});
