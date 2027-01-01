import { describe, it, expect } from 'vitest';
import {
  errorAfterSend,
  fromBreez,
  fromPreimage,
  fromError,
  unavailable,
  PENDING_MESSAGE,
  NO_WALLET_MESSAGE
} from './paymentOutcome';

const PRE = 'ab'.repeat(32);

describe('Breez results are decided by status', () => {
  it('completed → sent, with the HTLC preimage', () => {
    const r = fromBreez({
      payment: {
        status: 'completed',
        details: { type: 'lightning', htlcDetails: { preimage: PRE } }
      }
    });
    expect(r).toEqual({ success: true, status: 'completed', preimage: PRE });
  });
  it('accepts the bare payment too (no { payment } wrapper)', () => {
    expect(fromBreez({ status: 'completed', details: { type: 'spark' } })).toMatchObject({
      success: true,
      preimage: ''
    });
  });
  it('failed → a clear error, never sent', () => {
    expect(fromBreez({ payment: { status: 'failed' } })).toMatchObject({
      success: false,
      status: 'failed'
    });
  });
  it('pending (still in flight after the wait) → pending, never sent', () => {
    expect(fromBreez({ payment: { status: 'pending' } })).toEqual({
      success: false,
      status: 'pending',
      error: PENDING_MESSAGE
    });
  });
  it('an unknown or missing status is pending, not sent', () => {
    expect(fromBreez({ payment: {} }).status).toBe('pending');
    expect(fromBreez(undefined).status).toBe('pending');
  });
});

describe('NWC / WebLN need a real preimage', () => {
  it('a 64-hex preimage → sent', () => {
    expect(fromPreimage(PRE)).toMatchObject({ success: true, preimage: PRE });
  });
  it('no or malformed preimage → pending', () => {
    for (const p of [undefined, '', 'abc', 42]) expect(fromPreimage(p).status).toBe('pending');
  });
});

describe('an error once the payment has started', () => {
  for (const text of [
    'rpc error: code = Unavailable desc = transport is closing',
    'status: DeadlineExceeded',
    'context deadline exceeded',
    'context canceled',
    'Service connectivity error: x',
    'Connect error: x',
    'error sending request for url (https://made.up/)',
    'Load failed',
    'unexpected EOF'
  ]) {
    it(`${text}: pending`, () => {
      expect(fromError(errorAfterSend(new Error(text)))).toEqual({
        success: false,
        status: 'pending',
        error: PENDING_MESSAGE
      });
    });
    it(`${text}, before it started: failed`, () => {
      expect(fromError(new Error(text))).toMatchObject({ status: 'failed', error: text });
    });
  }

  for (const text of [
    'no route',
    'Insufficient funds',
    'invoice expired',
    'User cancelled',
    'User canceled the payment',
    'User rejected',
    'Payment canceled by user',
    'Disconnect error',
    'Payload failed the check',
    'Invalid typeof amount'
  ])
    it(`${text}: failed`, () => {
      expect(fromError(errorAfterSend(new Error(text)))).toEqual({
        success: false,
        status: 'failed',
        error: text
      });
    });
});

describe('errors', () => {
  it('a timeout may still pay: pending', () => {
    expect(fromError(new Error('NWC request timeout')).status).toBe('pending');
    expect(fromError(new Error('Zap timed out')).status).toBe('pending');
  });
  it('anything else is a failure with its message', () => {
    expect(fromError(new Error('insufficient balance'))).toMatchObject({
      status: 'failed',
      error: 'insufficient balance'
    });
  });
  it('no wallet is unavailable, with the fixed message', () => {
    expect(unavailable()).toEqual({
      success: false,
      status: 'unavailable',
      error: NO_WALLET_MESSAGE
    });
  });
  it("carries the wallet's own error code, and nothing else's", () => {
    const refusal = fromError(Object.assign(new Error('Payment failed'), { code: 'ALREADY_PAID' }));
    expect(refusal).toEqual({ success: false, status: 'failed', error: 'Payment failed', code: 'ALREADY_PAID' });
    expect(fromError(Object.assign(new Error('NWC request timeout'), { code: 'OTHER' }))).toEqual({
      success: false,
      status: 'pending',
      error: PENDING_MESSAGE,
      code: 'OTHER'
    });
    // No code, a non-string one (a DOMException's), an empty one: left off.
    for (const err of [new Error('x'), Object.assign(new Error('x'), { code: 13 }), Object.assign(new Error('x'), { code: '' }), 'timeout']) {
      expect(fromError(err).code).toBeUndefined();
    }
    expect(fromError(Object.assign(new Error('x'), { code: 13 }))).toEqual({
      success: false,
      status: 'failed',
      error: 'x'
    });
  });
});
