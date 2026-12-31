/** A made-up wallet for on-chain sends: a balance, a list, and what happens to each send. */
import {
  createOnchainSends,
  NotSentError,
  type OnchainWallet,
  type Prepared,
  type WalletPayment
} from '$lib/wallet/onchainSend';

export const USD = 'usd-token';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const ADDRESS = 'bc1qmadeupaddress';
export const FEE = 200;

export const listed = (over: Partial<WalletPayment> = {}): WalletPayment => ({
  id: 'other',
  paymentType: 'receive',
  status: 'completed',
  amount: 500n,
  fees: 0n,
  timestamp: 0,
  method: 'lightning',
  details: { type: 'lightning' },
  ...over
});

/** localStorage, locks and a clock that a "reload" or a second tab shares. */
export function madeUpDevice() {
  const items = new Map<string, string>();
  const held = new Set<string>();
  const device = {
    now: 1_800_000_000_000,
    full: false,
    items,
    held,
    /** Runs once a tab has its turn, before it does anything. */
    onTurn: () => {},
    /** What one tab, or the page after a reload, works with. */
    tab: () =>
      createOnchainSends({
        storage: {
          getItem: (name) => items.get(name) ?? null,
          setItem: (name, value) => {
            if (device.full) throw new DOMException('full', 'QuotaExceededError');
            items.set(name, value);
          },
          removeItem: (name) => void items.delete(name)
        },
        lock: async (name, work) => {
          if (held.has(name)) return null;
          held.add(name);
          device.onTurn();
          try {
            return await work();
          } finally {
            held.delete(name);
          }
        },
        now: () => device.now,
        newKey: () => `key-${++keys}`
      })
  };
  let keys = 0;
  return device;
}

type Outcome =
  | 'answers'
  | 'answers pending'
  | 'answers failed'
  /** The money leaves, and an error comes back instead of the payment. */
  | 'leaves, then an error'
  /** The same, and the payment never shows up in the list. */
  | 'leaves unlisted, then an error'
  | 'never starts'
  | Error;

export function madeUpWallet(device: { now: number }, identity = 'wallet-a') {
  const seconds = () => Math.floor(device.now / 1000);
  const list: WalletPayment[] = [];
  const balance = { sats: 100_000n, usd: 5_000_000n };
  const saved = { ...balance };
  /** Each payment that really started, by its id. */
  const started = new Set<string>();
  const asked: { key?: string; amount: number }[] = [];
  let ids = 0;

  const state = {
    list,
    balance,
    started,
    asked,
    outcome: 'answers' as Outcome,
    /** What a preparation needs from the USD balance, if anything. */
    fromUsd: false,
    fee: FEE,
    syncs: true,
    findFails: false,
    listFails: false,
    prepareFails: null as null | Error,
    prepared: [] as { address: string; amountSats: number }[],
    /** Runs while the wallet is sending. */
    meanwhile: async () => {},
    receive(over: Partial<WalletPayment> = {}) {
      const p = listed({ id: `in-${++ids}`, timestamp: seconds(), ...over });
      list.push(p);
      balance.sats += BigInt(p.amount);
    }
  };

  function start(prepared: MadeUpPrepared, key: string | undefined, shows: boolean) {
    const id = key ?? `usd-${++ids}`;
    const earlier = list.find((p) => p.id === id);
    if (earlier) return earlier;
    const amount = BigInt(prepared.amount);
    if (!started.has(id)) {
      started.add(id);
      if (prepared.conversionEstimate) balance.usd -= 1_000_000n;
      else balance.sats -= amount + BigInt(state.fee);
    }
    const payment = listed({
      id,
      paymentType: 'send',
      amount,
      fees: BigInt(state.fee),
      timestamp: seconds(),
      method: 'withdraw',
      status: state.outcome === 'answers pending' ? 'pending' : 'completed',
      details: { type: 'withdraw', txId: 'tx-1', destinationAddress: prepared.address },
      ...(prepared.conversionEstimate
        ? {
            conversionDetails: {
              status: 'completed',
              conversions: [
                {
                  provider: 'amm',
                  status: 'completed',
                  from: { asset: { identifier: USD }, amount: 1_000_000n },
                  to: { asset: {}, amount: amount + BigInt(state.fee) }
                }
              ]
            }
          }
        : {})
    });
    if (shows) list.push(payment);
    return payment;
  }

  const wallet: OnchainWallet<MadeUpPrepared> = {
    identity,
    usdToken: USD,
    balances: async () => ({ ...saved }),
    async paymentsSince(from) {
      if (state.listFails) throw new Error('Storage error: made up');
      return structuredClone(list.filter((p) => p.timestamp >= from));
    },
    async find(id) {
      if (state.findFails) throw new Error('Storage error: made up');
      return structuredClone(list.find((p) => p.id === id) ?? null);
    },
    async sync() {
      if (state.syncs) Object.assign(saved, balance);
      return state.syncs;
    },
    async prepare(address, amountSats) {
      state.prepared.push({ address, amountSats });
      if (state.prepareFails) throw state.prepareFails;
      const fee = { feeSats: state.fee, feeRate: 1 };
      return {
        feeQuote: { fast: fee, medium: fee, slow: fee },
        prepareResponse: {
          address,
          amount: BigInt(amountSats),
          ...(state.fromUsd && { conversionEstimate: {} })
        }
      };
    },
    async send(prepared, key) {
      asked.push({ key, amount: Number(prepared.amount) });
      await state.meanwhile();
      const { outcome } = state;
      if (outcome instanceof Error) throw outcome;
      if (outcome === 'never starts') throw new Error('Network error: made up');
      if (outcome === 'answers failed')
        return listed({ id: key ?? 'usd-failed', paymentType: 'send', status: 'failed' });
      const payment = start(prepared, key, outcome !== 'leaves unlisted, then an error');
      if (outcome.endsWith('then an error')) throw new Error('Network error: made up');
      return payment;
    }
  };
  return Object.assign(state, { wallet });
}

export interface MadeUpPrepared extends Prepared {
  address: string;
}
export { NotSentError };
