import { describe, expect, it } from 'vitest';
import {
  INVOICE_AMOUNT_MESSAGE,
  InvoiceAmountError,
  invoiceFor,
  invoiceMsats
} from './invoiceAmount';
import {
  ASKED_MSATS,
  makeInvoice,
  RIGHT_INVOICE,
  withPrefix,
  WRONG_INVOICES
} from '../test/fixtures/invoices';

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return e;
  }
  return undefined;
};

describe('an invoice for the amount asked for', () => {
  it('is passed on as it is', () => {
    expect(invoiceFor(ASKED_MSATS, RIGHT_INVOICE)).toBe(RIGHT_INVOICE);
  });

  it('may be in capitals, or start with lightning:', () => {
    expect(invoiceFor(ASKED_MSATS, RIGHT_INVOICE.toUpperCase())).toBe(RIGHT_INVOICE.toUpperCase());
    expect(invoiceFor(ASKED_MSATS, `lightning:${RIGHT_INVOICE}`)).toBe(RIGHT_INVOICE);
    expect(invoiceFor(ASKED_MSATS, `LIGHTNING:${RIGHT_INVOICE.toUpperCase()}`)).toBe(
      RIGHT_INVOICE.toUpperCase()
    );
  });
});

it('the checksum written for the refused cases is a right one', () => {
  expect(withPrefix('lnbc210n')).toBe(RIGHT_INVOICE);
  expect(withPrefix('lnbc21m')).toBe(makeInvoice('21m'));
});

describe('any other invoice is refused, with its own error', () => {
  for (const [what, invoice] of WRONG_INVOICES) {
    it(what, () => {
      const error = refusal(() => invoiceFor(ASKED_MSATS, invoice));
      expect(error).toBeInstanceOf(InvoiceAmountError);
      expect((error as Error).message).toBe(INVOICE_AMOUNT_MESSAGE);
    });
  }

  it('in capitals or with lightning: too', () => {
    const more = makeInvoice('21m');
    for (const invoice of [more.toUpperCase(), `lightning:${more}`]) {
      expect(refusal(() => invoiceFor(ASKED_MSATS, invoice))).toBeInstanceOf(InvoiceAmountError);
    }
  });

  it('when there was no amount to ask for', () => {
    for (const asked of [0, -21_000, NaN, Infinity, 0.5]) {
      expect(refusal(() => invoiceFor(asked, RIGHT_INVOICE))).toBeInstanceOf(InvoiceAmountError);
    }
  });
});

it('reads every unit an amount can be written in', () => {
  for (const [amount, msats] of [
    ['1m', 100_000_000],
    ['2500u', 250_000_000],
    ['210n', 21_000],
    ['210010p', 21_001],
    ['1', 100_000_000_000],
    ['210011p', null],
    ['0n', null],
    ['', null]
  ] as [string, number | null][]) {
    expect(invoiceMsats(makeInvoice(amount)), amount).toBe(msats);
  }
});
