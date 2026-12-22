/** Made-up invoices: they read correctly, and nobody could pay them. */
import { bech32 } from 'bech32';

/** `amount` as it's written in an invoice: "210n", "2500u", "1m", "" for none. */
export function makeInvoice(amount: string): string {
  // A timestamp, no fields, and a blank signature.
  return bech32.encode(`lnbc${amount}`, new Array(7 + 104).fill(0), 2000);
}

const LETTERS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/**
 * Any text in front, with a checksum that is right for that text, so that only
 * the text itself can be the reason it's refused. By hand, because the bech32
 * package won't write a space or a letter outside ASCII.
 */
export function withPrefix(prefix: string): string {
  const step = (sum: number, value: number) => {
    const top = sum >>> 25;
    let next = ((sum & 0x1ffffff) << 5) ^ value;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((part, i) => {
      if ((top >> i) & 1) next ^= part;
    });
    return next;
  };
  const codes = [...prefix.toLowerCase()].map((c) => c.codePointAt(0)!);
  const data = new Array(7 + 104).fill(0);
  const all = [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31), ...data];
  const sum = [...all, 0, 0, 0, 0, 0, 0].reduce(step, 1) ^ 1;
  const checksum = [25, 20, 15, 10, 5, 0].map((shift) => (sum >>> shift) & 31);
  return prefix + '1' + [...data, ...checksum].map((v) => LETTERS[v]).join('');
}

/** 21 sats: what the tests ask for. */
export const ASKED_MSATS = 21_000;
export const RIGHT_INVOICE = makeInvoice('210n');

const LARGER_INVOICE = makeInvoice('21m');

/** Text that only ends like an invoice for 21 sats. All of it has to be one. */
export const NOT_ONLY_AN_INVOICE: [string, string][] = [
  [
    'a bitcoin address link',
    'bitcoin:BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4?amount=0.5&message=lnbc210n'
  ],
  ['a bitcoin link with an invoice in it', `bitcoin:?lightning=${LARGER_INVOICE}&message=lnbc210n`],
  ['an invoice, then more text', `${LARGER_INVOICE}?x=lnbc210n`],
  ['an invoice, a space, then more text', `${LARGER_INVOICE} lnbc210n`],
  ['a lightning link, then more text', `lightning:${LARGER_INVOICE}?x=lnbc210n`],
  ['a web address', 'https://pay.example.com/?x=lnbc210n'],
  ['letters in front', 'xxlnbc210n'],
  ['a network that does not exist', 'lnurl210n'],
  ['an amount with other letters in it', 'lnbc9x210n'],
  ['text after the amount', 'lnbc210nx'],
  ['a letter outside ASCII', 'lnbc\u00e9210n'],
  ['an emoji', 'ln\u{1f35e}bc210n']
].map(([what, prefix]) => [what, withPrefix(prefix)]);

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
  ['capitals and small letters mixed', 'lnBC' + RIGHT_INVOICE.slice(4)],
  ['not even text', { amount: 21 }],
  ...NOT_ONLY_AN_INVOICE
];
