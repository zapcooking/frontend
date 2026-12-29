import { describe, expect, it } from 'vitest';
import { activityMessage, activityTime, formatActivityAmount } from './activity';

describe('what was written with a payment', () => {
  for (const comment of ['Sent with love', 'Received, thank you!', 'Great soup', 'lnbc is a prefix'])
    it(`shows ${comment}`, () => expect(activityMessage({ comment })).toBe(comment));
  for (const comment of ['Sent', 'Payment received', '⚡ zap from alice', 'lnbc10u1p3abc', 'LNURL1DP68', '{"kind":9734}', '[["p","x"]]', '  '])
    it(`leaves out ${comment}`, () => expect(activityMessage({ comment })).toBe(''));
  it('leaves out what is not text', () =>
    expect(activityMessage({ comment: { a: 1 } as never, description: 'Soup' })).toBe('Soup'));
  it("shows the wallet's description, but not next to a person", () => {
    expect(activityMessage({ description: 'Coffee' })).toBe('Coffee');
    expect(activityMessage({ description: 'Coffee', pubkey: 'a' })).toBe('');
    expect(activityMessage({ comment: 'Sent', description: 'Coffee' })).toBe('Coffee');
  });
});

it('says when, no longer than needed', () => {
  const now = new Date(2026, 11, 25, 18);
  const at = (...d: [number, number, number, number, number]) => activityTime(new Date(...d).getTime() / 1000, now);
  expect(at(2026, 11, 25, 15, 5)).toMatch(/^Today, 3:05\sPM$/);
  expect(at(2026, 11, 24, 15, 5)).toMatch(/^Dec 24, 3:05\sPM$/);
  expect(at(2025, 11, 24, 15, 5)).toMatch(/^Dec 24, 2025, 3:05\sPM$/);
});

it('writes sats and dollars', () => {
  expect(formatActivityAmount({ amount: 48727 })).toBe('48,727 sats');
  const asset = { amount: '1234567890', decimals: 6, ticker: 'USDB' };
  expect(formatActivityAmount({ amount: 0, asset } as never)).toBe('$1,234.56 USDB');
});
