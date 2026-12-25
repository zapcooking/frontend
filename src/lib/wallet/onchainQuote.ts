/**
 * An on-chain payment is prepared first (that's where the fee comes from) and
 * sent later. It's sent only for the address and amount it was prepared for.
 */
import type { OnchainFeeQuote } from '$lib/spark';

/** What the send window held when a fee was asked for. */
export interface OnchainAsk {
  address: string;
  /** The amount in the box. With `sendAll` that includes the fee. */
  amountSats: number;
  sendAll: boolean;
  walletId: number | null;
}

export interface OnchainQuote<P> {
  ask: OnchainAsk;
  feeQuote: OnchainFeeQuote;
  /** What the recipient gets: the amount that was prepared. */
  recipientSats: number;
  prepareResponse: P;
}

export type OnchainAnswer<P> =
  | { kind: 'quote'; quote: OnchainQuote<P> }
  | { kind: 'error'; message: string }
  /** The window holds something else by now. */
  | { kind: 'changed' };

type Prepare<P> = (
  address: string,
  amountSats: number
) => Promise<{ feeQuote: OnchainFeeQuote; prepareResponse: P }>;

const sameAsk = (a: OnchainAsk, b: OnchainAsk): boolean =>
  a.address === b.address &&
  a.amountSats === b.amountSats &&
  a.sendAll === b.sendAll &&
  a.walletId === b.walletId;

/** The prepared payment, if the window still holds what it was made for. */
export const preparedFor = <P>(quote: OnchainQuote<P> | null, now: OnchainAsk): P | null =>
  quote && sameAsk(quote.ask, now) ? quote.prepareResponse : null;

async function prepareFor<P>(ask: OnchainAsk, prepare: Prepare<P>): Promise<OnchainQuote<P>> {
  const { address, amountSats, sendAll } = ask;
  if (!sendAll) {
    return { ask, recipientSats: amountSats, ...(await prepare(address, amountSats)) };
  }

  // The fee comes out of the amount, and is only known once something is prepared.
  const lessFee = ({ feeQuote }: { feeQuote: OnchainFeeQuote }): number => {
    const left = amountSats - feeQuote.fast.feeSats;
    if (left <= 0) throw new Error('Balance is too low to cover the network fee');
    return left;
  };
  let recipientSats = lessFee(await prepare(address, Math.min(amountSats, 1000)));
  let result = await prepare(address, recipientSats);
  const adjusted = lessFee(result);
  if (adjusted !== recipientSats) {
    recipientSats = adjusted;
    result = await prepare(address, recipientSats);
    lessFee(result);
  }
  return { ask, recipientSats, ...result };
}

/** Asks for fees, one ask at a time: only the answer to the latest one counts. */
export function createOnchainQuotes<P>(prepare: Prepare<P>) {
  let latest = 0;
  return {
    /** The answer to whatever was asked no longer matters. */
    forget() {
      latest++;
    },
    /** Null when it was forgotten, or asked again, while it was on its way. */
    async get(ask: OnchainAsk, now: () => OnchainAsk): Promise<OnchainAnswer<P> | null> {
      const mine = ++latest;
      let answer: OnchainAnswer<P>;
      try {
        answer = { kind: 'quote', quote: await prepareFor(ask, prepare) };
      } catch (e) {
        answer = {
          kind: 'error',
          message: e instanceof Error ? e.message : 'Failed to prepare on-chain payment'
        };
      }
      if (mine !== latest) return null;
      return sameAsk(ask, now()) ? answer : { kind: 'changed' };
    }
  };
}
