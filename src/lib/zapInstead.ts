/**
 * "Zap instead" for a Lightning invoice card that can no longer be paid —
 * it is already paid, or expired. The card offers to zap the note's author
 * the same amount instead, attached to the note that carried the invoice.
 *
 * The rules, kept free of Svelte and wallet imports so they are testable.
 * LightningInvoiceCard owns the state they decide, and oneTapZap's
 * sendZapAmount sends the zap.
 */

import { PENDING_MESSAGE, type PaymentResult, type PaymentStatus } from './wallet/paymentOutcome';

/** The card's error lines, worded the same in every client. */
export const ALREADY_PAID_MESSAGE = 'This invoice has already been paid.';
export const PAID_OR_CANCELED_MESSAGE = 'Invoice already paid or canceled.';
export const EXPIRED_MESSAGE = 'This invoice has expired.';
export const NO_LIGHTNING_ADDRESS_MESSAGE = 'They have no lightning address.';
export const CANNOT_RECEIVE_ZAPS_MESSAGE = 'Their lightning address cannot receive zaps.';

/** The pill's label once it is armed: the next tap sends. */
export const SEND_ZAP_LABEL = 'Send zap';

/** How long a large zap stays armed before the pill asks again. */
export const ZAP_INSTEAD_ARM_MS = 15000;

/** What a wallet refusal that ends an invoice said: which kind of no. */
export type InvoiceRefusal = 'already-paid' | 'paid-or-canceled' | 'expired';

const CANCELED_WORDS = /\bpaid or canceled\b/i;
// "already been paid" is the perfect tense of the same answer: "This
// invoice has already been paid." is how wallets word it.
const PAID_WORDS = /\b(?:already (?:been )?paid|invoice paid|already settled)\b/i;
const REJECTED_WORDS =
  /\b(?:RecipientRejected|IncorrectPaymentDetails|incorrect_or_unknown_payment_details|FAILURE_REASON_INCORRECT_PAYMENT_DETAILS)\b/i;
// Deliberately narrow: matches an expired invoice/payment request, never
// `PaymentExpired` (which is a routing timeout — indeterminate).
const EXPIRED_WORDS = /\b(?:invoice|payment request) (?:is |has )?expired\b/i;

/**
 * A payment result that means the invoice can no longer be paid, or null
 * for anything else. Only a definitive refusal counts: `failed` is the
 * wallet answering no with nothing moved. `pending` — a timeout, a lost
 * answer — may still have paid, so it never offers a second spend, however
 * its message reads.
 */
export function invoiceRefusal(result: PaymentResult): InvoiceRefusal | null {
  if (result.status !== 'failed') return null;
  const code = (result.code ?? '').toUpperCase();
  if (code === 'ALREADY_PAID' || code === 'INVOICE_ALREADY_PAID') return 'already-paid';
  if (code === 'INVOICE_EXPIRED') return 'expired';
  const message = result.error ?? '';
  if (CANCELED_WORDS.test(message)) return 'paid-or-canceled';
  if (PAID_WORDS.test(message)) return 'already-paid';
  if (REJECTED_WORDS.test(message)) return 'paid-or-canceled';
  if (EXPIRED_WORDS.test(message)) return 'expired';
  return null;
}

/** The card's error line for a refusal. */
export function invoiceRefusalMessage(refusal: InvoiceRefusal): string {
  if (refusal === 'expired') return EXPIRED_MESSAGE;
  return refusal === 'already-paid' ? ALREADY_PAID_MESSAGE : PAID_OR_CANCELED_MESSAGE;
}

export interface ZapInsteadOffer {
  /** What the invoice asks for; null when it states no amount. */
  amountSats: number | null;
  /** The note carrying the invoice, when the card knows it. */
  note: { id?: string; pubkey?: string } | null | undefined;
  /** The viewer's pubkey, when they have one. */
  viewerPubkey: string | null;
  /** A wallet that can pay here is connected. */
  canPay: boolean;
  /** The author's lightning address is known — the app's zap-offer gate. */
  authorZappable: boolean;
}

/**
 * Whether the card may offer "Zap N sats instead": there is an amount to
 * match, the card knows the note that carries the invoice, it is not the
 * viewer's own note, a wallet can pay, and the author can be zapped.
 */
export function canOfferZapInstead(offer: ZapInsteadOffer): boolean {
  return (
    (offer.amountSats ?? 0) >= 1 &&
    !!offer.note?.id &&
    !!offer.note.pubkey &&
    offer.note.pubkey !== offer.viewerPubkey &&
    offer.canPay &&
    offer.authorZappable
  );
}

/** "Zap 69 sats instead" */
export function zapInsteadLabel(amountSats: number): string {
  return `Zap ${amountSats.toLocaleString()} ${amountSats === 1 ? 'sat' : 'sats'} instead`;
}

/**
 * Whether the first tap only arms the zap. `maxOneTapSats` is the most the
 * app zaps without a confirmation step (its one-tap ceiling): up to and
 * including it one tap sends, above it the pill asks again.
 */
export function zapInsteadNeedsConfirm(amountSats: number, maxOneTapSats: number): boolean {
  return amountSats > maxOneTapSats;
}

/** What a tap on the pill does. */
export type ZapInsteadTap = 'ignore' | 'arm' | 'send';

export function zapInsteadTap(
  state: { amountSats: number; busy: boolean; armed: boolean },
  maxOneTapSats: number
): ZapInsteadTap {
  if (state.busy || !(state.amountSats >= 1)) return 'ignore';
  return zapInsteadNeedsConfirm(state.amountSats, maxOneTapSats) && !state.armed ? 'arm' : 'send';
}

export type ZapInsteadOutcome =
  | { kind: 'completed' }
  /** It may still go through: never a retry, never another way to pay. */
  | { kind: 'pending'; message: string }
  /**
   * `retry` keeps the pill up for another try (the wallet, the route, the
   * LNURL service). Without it the author cannot take this zap — no
   * lightning address, no zap support, the amount refused — so there is
   * nothing "instead" left to offer.
   */
  | { kind: 'error'; message: string; retry: boolean };

/** What the zap path reports (oneTapZap's result). */
export interface ZapInsteadResult {
  success?: boolean;
  amount?: number;
  status?: PaymentStatus | 'prepare';
  error?: string;
}

const NO_ADDRESS = /no lightning address|invalid lightning address format/i;
const NO_ZAP_SUPPORT = /does not support (?:nostr )?zaps/i;
/** ZapManager's wording, in millisats. */
const AMOUNT_REFUSED = /outside allowed range (\d+)-(\d+)/;

export function zapInsteadOutcome(result: ZapInsteadResult): ZapInsteadOutcome {
  if (result.status === 'completed') return { kind: 'completed' };
  if (result.status === 'pending') {
    return { kind: 'pending', message: result.error || PENDING_MESSAGE };
  }
  const message = result.error || 'Payment failed';
  if (result.status === 'prepare') {
    if (NO_ADDRESS.test(message)) {
      return { kind: 'error', message: NO_LIGHTNING_ADDRESS_MESSAGE, retry: false };
    }
    if (NO_ZAP_SUPPORT.test(message)) {
      return { kind: 'error', message: CANNOT_RECEIVE_ZAPS_MESSAGE, retry: false };
    }
    const range = AMOUNT_REFUSED.exec(message);
    if (range) {
      const min = Math.ceil(Number(range[1]) / 1000);
      const max = Math.floor(Number(range[2]) / 1000);
      return {
        kind: 'error',
        message: `Amount must be ${min.toLocaleString()}\u2013${max.toLocaleString()} sats.`,
        retry: false
      };
    }
  }
  return { kind: 'error', message, retry: true };
}
