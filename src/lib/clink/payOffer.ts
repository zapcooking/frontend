/**
 * Paying a CLINK offer: ask the service for an invoice, check its amount, pay.
 *
 * - The member typed the amount: the invoice has to be for exactly that.
 * - The service sets the price: it's paid at once only when the invoice is for
 *   the price that was shown. Otherwise the member sees the invoice's own
 *   amount and is asked once.
 * - An invoice with no amount, or one that can't be read, is never paid.
 */
import {
  InvoiceAmountError,
  assertPayableAmount,
  invoiceFor,
  invoiceMsats
} from '$lib/invoiceAmount';
import { sendPayment } from '$lib/wallet/walletManager';
import type { PaymentResult } from '$lib/wallet/paymentOutcome';
import { requestInvoice } from './nofferClient';
import type { NofferData } from './types';

export interface OfferInvoice {
  bolt11: string;
  /** The invoice's own amount. */
  msats: number;
}

/** Paid (or not: see the result), or an amount the member has to agree to first. */
export type OfferStep =
  { kind: 'sent'; result: PaymentResult; msats: number } | { kind: 'ask'; invoice: OfferInvoice };

export const offerNeedsAmount = (offer: NofferData): boolean => offer.pricingType !== 'fixed';

/** "21", or "21.5" for an invoice that isn't in whole sats. */
export const formatOfferSats = (msats: number): string =>
  (msats / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 });

/** `typedSats` is only used when the offer needs one. `onPaying` runs just before the wallet. */
export async function payOffer(
  offer: NofferData,
  typedSats: number,
  onPaying: () => void = () => {}
): Promise<OfferStep> {
  const typed = offerNeedsAmount(offer);
  if (typed) assertPayableAmount(typedSats * 1000);

  const { bolt11 } = await requestInvoice(offer, {
    amountSats: typed ? typedSats : undefined,
    description: `Offer: ${offer.offerId}`
  });

  if (typed) {
    const msats = typedSats * 1000;
    const invoice = { bolt11: invoiceFor(msats, bolt11), msats };
    onPaying();
    return { kind: 'sent', result: await payOfferInvoice(offer, invoice), msats };
  }

  const msats = invoiceMsats(bolt11);
  if (msats === null) throw new InvoiceAmountError();
  const invoice = { bolt11: invoiceFor(msats, bolt11), msats };
  if (offer.price == null || msats !== offer.price * 1000) return { kind: 'ask', invoice };
  onPaying();
  return { kind: 'sent', result: await payOfferInvoice(offer, invoice), msats };
}

/** Pay an invoice `payOffer` checked, or one the member agreed to. */
export function payOfferInvoice(offer: NofferData, invoice: OfferInvoice): Promise<PaymentResult> {
  return sendPayment(invoice.bolt11, {
    // Spark pays this amount, so it has to be the invoice's own.
    amount: Math.floor(invoice.msats / 1000),
    description: `CLINK offer: ${offer.offerId}`,
    pubkey: offer.pubkey
  });
}
