/**
 * An invoice someone else's server made for us is paid only when it's for
 * exactly the amount that was asked for, in millisats. Anything that fetches
 * an invoice for a chosen amount goes through `invoiceFor` before the invoice
 * reaches a wallet, a QR code or a payment window.
 */
import { decode } from '@gandlaf21/bolt11-decode';

export const INVOICE_AMOUNT_MESSAGE = "The invoice amount didn't match. Nothing was paid.";

/** Its own type, so it can be told apart from a payment that failed. */
export class InvoiceAmountError extends Error {
  constructor(message = INVOICE_AMOUNT_MESSAGE) {
    super(message);
    this.name = 'InvoiceAmountError';
  }
}

/** The invoice as wallets take it: no `lightning:` in front, no spaces around it. */
const plain = (invoice: unknown): string =>
  typeof invoice === 'string' ? invoice.trim().replace(/^lightning:/i, '') : '';

/** The invoice's own amount in millisats; null if it has none or can't be read. */
export function invoiceMsats(invoice: unknown): number | null {
  try {
    // The decoder checks the checksum and the amount's unit and range.
    const amount = decode(plain(invoice)).sections.find(
      (s: { name: string; value?: unknown }) => s.name === 'amount'
    )?.value;
    if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return null;
    const msats = Number(amount);
    return Number.isSafeInteger(msats) && msats > 0 ? msats : null;
  } catch {
    return null;
  }
}

/** Call before asking for an invoice: there is nothing to match without a real amount. */
export function assertPayableAmount(msats: number): void {
  if (!Number.isSafeInteger(msats) || msats <= 0) {
    throw new InvoiceAmountError('Choose an amount to pay.');
  }
}

/** The invoice to pay, or an InvoiceAmountError unless it's for exactly `msats`. */
export function invoiceFor(msats: number, invoice: unknown): string {
  assertPayableAmount(msats);
  if (invoiceMsats(invoice) !== msats) throw new InvoiceAmountError();
  return plain(invoice);
}
