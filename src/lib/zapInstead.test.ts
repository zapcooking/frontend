import { describe, it, expect } from 'vitest';
import {
  ALREADY_PAID_MESSAGE,
  CANNOT_RECEIVE_ZAPS_MESSAGE,
  EXPIRED_MESSAGE,
  NO_LIGHTNING_ADDRESS_MESSAGE,
  PAID_OR_CANCELED_MESSAGE,
  SEND_ZAP_LABEL,
  canOfferZapInstead,
  invoiceRefusal,
  invoiceRefusalMessage,
  zapInsteadLabel,
  zapInsteadNeedsConfirm,
  zapInsteadOutcome,
  zapInsteadTap
} from './zapInstead';
import { PENDING_MESSAGE } from './wallet/paymentOutcome';

/**
 * "Zap N sats instead" on an invoice card that can no longer be paid.
 * Same rules as Sidecar's bell invoice card.
 */

const refused = (error: string, code?: string) => ({ success: false, status: 'failed' as const, error, code });

const NOTE = { id: 'e'.repeat(64), pubkey: 'b'.repeat(64) };
const ME = 'f'.repeat(64);
const offer = (o: Partial<Parameters<typeof canOfferZapInstead>[0]> = {}) => ({
  amountSats: 69,
  note: NOTE,
  viewerPubkey: ME,
  canPay: true,
  authorZappable: true,
  ...o
});

describe('invoiceRefusal — a wallet answer that means the invoice can no longer be paid', () => {
  it('goes by the wallet’s own code first', () => {
    for (const code of ['ALREADY_PAID', 'INVOICE_ALREADY_PAID', 'already_paid']) {
      expect(invoiceRefusal(refused('Payment failed', code))).toBe('already-paid');
    }
    // Any other code still needs the words.
    expect(invoiceRefusal(refused('Insufficient balance', 'INSUFFICIENT_BALANCE'))).toBeNull();
    expect(invoiceRefusal(refused('Payment failed', 'PAYMENT_FAILED'))).toBeNull();
  });

  it('a refusal that says it was paid', () => {
    for (const error of [
      'This invoice has already been paid.',
      'this invoice has already been paid',
      'Invoice already paid.',
      'Invoice already settled',
      'Payment failed: invoice paid'
    ]) {
      expect(invoiceRefusal(refused(error)), error).toBe('already-paid');
    }
    expect(invoiceRefusalMessage('already-paid')).toBe(ALREADY_PAID_MESSAGE);
  });

  it('a refusal that only the failure code names', () => {
    for (const error of [
      'Invoice already paid or canceled.',
      'RecipientRejected',
      'IncorrectPaymentDetails',
      'incorrect_or_unknown_payment_details',
      'Payment failed: FAILURE_REASON_INCORRECT_PAYMENT_DETAILS',
      'FAILURE_REASON_INCORRECT_PAYMENT_DETAILS: invoice not found or paid'
    ]) {
      expect(invoiceRefusal(refused(error)), error).toBe('paid-or-canceled');
    }
    expect(invoiceRefusalMessage('paid-or-canceled')).toBe(PAID_OR_CANCELED_MESSAGE);
  });

  it('a refusal that says the invoice expired', () => {
    expect(invoiceRefusal(refused('Payment failed', 'INVOICE_EXPIRED'))).toBe('expired');
    expect(invoiceRefusal(refused('Payment failed', 'invoice_expired'))).toBe('expired');
    for (const error of [
      'This invoice has expired.',
      'Invoice expired',
      'Invoice is expired',
      'Payment request has expired'
    ]) {
      expect(invoiceRefusal(refused(error)), error).toBe('expired');
    }
    expect(invoiceRefusalMessage('expired')).toBe(EXPIRED_MESSAGE);
  });

  it('is not offered for any other failure', () => {
    for (const error of [
      'Insufficient balance.',
      'FAILURE_REASON_INSUFFICIENT_BALANCE',
      'No route found.',
      'RouteNotFound',
      'FAILURE_REASON_NO_ROUTE',
      'Payment failed after retries.',
      'RetriesExhausted',
      'Payment timed out.',
      'PaymentExpired',
      'FAILURE_REASON_TIMEOUT',
      'Payment failed.',
      'The payment failed. No sats were sent.',
      'NWC error',
      ''
    ]) {
      expect(invoiceRefusal(refused(error)), error).toBeNull();
    }
    expect(invoiceRefusal({ success: false, status: 'failed' })).toBeNull();
  });

  it('never on an indeterminate outcome, however its message reads', () => {
    // A timeout or a lost answer may still have paid: a second spend is the one mistake to avoid.
    const refusal = { success: false, error: 'Invoice already paid or canceled.', code: 'ALREADY_PAID' };
    expect(invoiceRefusal({ ...refusal, status: 'pending' })).toBeNull();
    expect(invoiceRefusal({ ...refusal, status: 'unavailable' })).toBeNull();
    expect(invoiceRefusal({ ...refusal, status: 'completed' })).toBeNull();
    // The same answer, definitive, does count.
    expect(invoiceRefusal({ ...refusal, status: 'failed' })).toBe('already-paid');
  });
});

describe('canOfferZapInstead — when the card may offer the zap', () => {
  it('needs an amount to match, the carrying note, a wallet, and a zappable author', () => {
    expect(canOfferZapInstead(offer())).toBe(true);
    expect(canOfferZapInstead({ ...offer(), viewerPubkey: null })).toBe(true);
  });

  it('never without an amount, a note, or a wallet', () => {
    expect(canOfferZapInstead(offer({ amountSats: null }))).toBe(false);
    expect(canOfferZapInstead(offer({ amountSats: 0 }))).toBe(false);
    expect(canOfferZapInstead(offer({ note: undefined }))).toBe(false);
    expect(canOfferZapInstead(offer({ note: { pubkey: NOTE.pubkey } }))).toBe(false);
    expect(canOfferZapInstead(offer({ note: { id: NOTE.id } }))).toBe(false);
    expect(canOfferZapInstead(offer({ canPay: false }))).toBe(false);
  });

  it('never on the viewer’s own note', () => {
    expect(canOfferZapInstead(offer({ note: { ...NOTE, pubkey: ME } }))).toBe(false);
  });

  it('follows the zap-offer gate: no lightning address, nothing offered', () => {
    expect(canOfferZapInstead(offer({ authorZappable: false }))).toBe(false);
  });
});

describe('the pill', () => {
  it('reads "Zap N sats instead", in the card’s own amount format', () => {
    expect(zapInsteadLabel(69)).toBe('Zap 69 sats instead');
    expect(zapInsteadLabel(1)).toBe('Zap 1 sat instead');
    expect(zapInsteadLabel(10000)).toBe(`Zap ${(10000).toLocaleString()} sats instead`);
    expect(SEND_ZAP_LABEL).toBe('Send zap');
  });

  it('asks again above the one-tap ceiling, and not up to it', () => {
    expect(zapInsteadNeedsConfirm(69, 10000)).toBe(false);
    expect(zapInsteadNeedsConfirm(9999, 10000)).toBe(false);
    expect(zapInsteadNeedsConfirm(10000, 10000)).toBe(false);
    expect(zapInsteadNeedsConfirm(10001, 10000)).toBe(true);
  });

  it('arms on the first tap of a large zap, sends on the second, and sends a small one at once', () => {
    expect(zapInsteadTap({ amountSats: 10000, busy: false, armed: false }, 10000)).toBe('send');
    expect(zapInsteadTap({ amountSats: 10001, busy: false, armed: false }, 10000)).toBe('arm');
    expect(zapInsteadTap({ amountSats: 10001, busy: false, armed: true }, 10000)).toBe('send');
  });

  it('ignores a tap while a zap is under way, or with nothing to send', () => {
    expect(zapInsteadTap({ amountSats: 69, busy: true, armed: false }, 10000)).toBe('ignore');
    expect(zapInsteadTap({ amountSats: 10001, busy: true, armed: true }, 10000)).toBe('ignore');
    expect(zapInsteadTap({ amountSats: 0, busy: false, armed: false }, 10000)).toBe('ignore');
  });
});

describe('zapInsteadOutcome — what the zap’s result means for the card', () => {
  it('sent', () => {
    expect(zapInsteadOutcome({ success: true, status: 'completed', amount: 69 })).toEqual({
      kind: 'completed'
    });
  });

  it('pending: may still go through — said so, and never a retry', () => {
    expect(zapInsteadOutcome({ success: false, status: 'pending' })).toEqual({
      kind: 'pending',
      message: PENDING_MESSAGE
    });
    expect(
      zapInsteadOutcome({ success: false, status: 'pending', error: 'Still waiting' })
    ).toMatchObject({ kind: 'pending', message: 'Still waiting' });
  });

  it('a payment that failed moved nothing: the pill stays for another try', () => {
    for (const status of ['failed', 'unavailable', 'prepare', undefined] as const) {
      const out = zapInsteadOutcome({ success: false, status, error: 'Something went wrong' });
      expect(out, String(status)).toEqual({ kind: 'error', message: 'Something went wrong', retry: true });
    }
    expect(zapInsteadOutcome({ success: false, status: 'unavailable', error: 'No wallet connected' })).toEqual({
      kind: 'error',
      message: 'No wallet connected',
      retry: true
    });
    // Signed out when the zap request was built.
    expect(zapInsteadOutcome({ success: false, status: 'prepare', error: 'NDK not initialized' })).toMatchObject({
      retry: true
    });
    expect(zapInsteadOutcome({ success: false })).toMatchObject({ message: 'Payment failed' });
  });

  it('the author has no lightning address: nothing to offer instead', () => {
    for (const error of [
      'User has no lightning address configured. Profile lud16: none. User may need to set up a Lightning address in their profile.',
      'Invalid lightning address format'
    ]) {
      expect(zapInsteadOutcome({ success: false, status: 'prepare', error }), error).toEqual({
        kind: 'error',
        message: NO_LIGHTNING_ADDRESS_MESSAGE,
        retry: false
      });
    }
  });

  it('the author’s address cannot receive zaps', () => {
    expect(
      zapInsteadOutcome({
        success: false,
        status: 'prepare',
        error: 'LNURL endpoint does not support Nostr zaps. allowsNostr: false, nostrPubkey: undefined'
      })
    ).toEqual({ kind: 'error', message: CANNOT_RECEIVE_ZAPS_MESSAGE, retry: false });
  });

  it('the amount is outside what the address takes', () => {
    expect(
      zapInsteadOutcome({
        success: false,
        status: 'prepare',
        error: 'Amount 69000 is outside allowed range 1000000-21000000000'
      })
    ).toEqual({
      kind: 'error',
      message: `Amount must be ${(1000).toLocaleString()}\u2013${(21000000).toLocaleString()} sats.`,
      retry: false
    });
  });

  it('an address that cannot be reached right now is worth another try', () => {
    const error = 'Failed to fetch LNURL pay request: Error: LNURL request failed: 500 Internal Server Error';
    expect(zapInsteadOutcome({ success: false, status: 'prepare', error })).toEqual({
      kind: 'error',
      message: error,
      retry: true
    });
  });
});

describe('the card’s wording', () => {
  it('is the same in every client', () => {
    expect(ALREADY_PAID_MESSAGE).toBe('This invoice has already been paid.');
    expect(PAID_OR_CANCELED_MESSAGE).toBe('Invoice already paid or canceled.');
    expect(EXPIRED_MESSAGE).toBe('This invoice has expired.');
    expect(NO_LIGHTNING_ADDRESS_MESSAGE).toBe('They have no lightning address.');
    expect(CANNOT_RECEIVE_ZAPS_MESSAGE).toBe('Their lightning address cannot receive zaps.');
  });
});
