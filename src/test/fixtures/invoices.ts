/** Made-up invoices: they read correctly, and nobody could pay them. */
import { bech32 } from 'bech32';

/** `amount` as it's written in an invoice: "210n", "2500u", "1m", "" for none. */
export function makeInvoice(amount: string): string {
  // A timestamp, no fields, and a blank signature.
  return bech32.encode(`lnbc${amount}`, new Array(7 + 104).fill(0), 2000);
}

/** 21 sats: what the tests ask for. */
export const ASKED_MSATS = 21_000;
export const RIGHT_INVOICE = makeInvoice('210n');

/** Everything that isn't an invoice for exactly 21 sats. */
export const WRONG_INVOICES: [string, unknown][] = [
  ['much more', makeInvoice('21m')],
  ['less', makeInvoice('200n')],
  ['1 millisat more', makeInvoice('210010p')],
  ['500 millisats more', makeInvoice('215n')],
  ['1 millisat less', makeInvoice('209990p')],
  ['no amount', makeInvoice('')],
  ['nothing', ''],
  ['plain text', 'not an invoice'],
  ['a Lightning address', 'cook@example.com'],
  ['a Lightning link', bech32.encode('lnurl', new Array(40).fill(1), 2000)],
  ['one cut short', RIGHT_INVOICE.slice(0, -10)],
  ['letters an invoice cannot have', RIGHT_INVOICE.slice(0, -1) + 'b'],
  ['a part of a millisat', makeInvoice('210011p')],
  ['an amount that is too large', makeInvoice('9'.repeat(40))],
  ['not even text', { amount: 21 }]
];
