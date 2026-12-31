/**
 * An on-chain send whose answer didn't arrive may still have gone through, so
 * it isn't started again as a new payment. A record of it is saved before the
 * wallet is asked to send, and stays until the wallet knows what happened.
 *
 * - The payment's key becomes its id in the wallet: it can be looked up, and
 *   trying again with it repeats the same payment.
 * - A payment from the USD balance can't have a key. It is recognized by its
 *   address and amount, and can't be tried again.
 * - A record that can't be read may stand for a payment too. It keeps the
 *   wallet locked until 8 days after that was first seen.
 *
 * No SDK here: the wallet is passed in, so the rules can be tested.
 */
import type { OnchainFeeQuote } from '$lib/spark';

const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** After the last try, before a check can count towards a new payment. */
export const QUIET_MS = HOUR;
/** Between the two checks a new payment needs. */
export const CHECKS_APART_MS = 10 * MINUTE;
/** After this, a new payment is possible whatever the checks say. */
export const LAST_RESORT_MS = 8 * DAY;
/** Payments listed from this long before the send are noted, to tell later ones apart. */
const LISTED_BEFORE_MS = DAY;
/** The wallet's clock and this device's may differ by this much. */
const CLOCK_SLACK_MS = 10 * MINUTE;

type Amount = bigint | number;
interface ConversionSide {
  asset: { identifier?: string };
  amount: Amount;
}
/** What is read of a payment in the wallet's list. */
export interface WalletPayment {
  id: string;
  paymentType: 'send' | 'receive';
  status: 'completed' | 'pending' | 'failed';
  amount: Amount;
  fees: Amount;
  /** Seconds. */
  timestamp: number;
  method: string;
  details?: {
    type: string;
    txId?: string;
    destinationAddress?: string;
    metadata?: { identifier?: string };
  };
  conversionDetails?: {
    status: string;
    conversions?: { provider: string; status: string; from: ConversionSide; to: ConversionSide }[];
  };
}

export interface Balances {
  sats: bigint;
  usd: bigint;
}

/** What a prepared payment says about where the money comes from. */
export interface Prepared {
  amount: Amount;
  tokenIdentifier?: string;
  conversionEstimate?: unknown;
}

export interface OnchainWallet<P extends Prepared> {
  /** The wallet's own public key: the same after it is removed and added again. */
  identity: string;
  usdToken: string;
  balances(): Promise<Balances>;
  /** Every payment in the list from then on. */
  paymentsSince(seconds: number): Promise<WalletPayment[]>;
  /** Null only if the wallet says there is none. */
  find(id: string): Promise<WalletPayment | null>;
  /** True if the balance and the list were both brought up to date. */
  sync(): Promise<boolean>;
  prepare(
    address: string,
    amountSats: number
  ): Promise<{ feeQuote: OnchainFeeQuote; prepareResponse: P }>;
  send(prepareResponse: P, key?: string): Promise<WalletPayment>;
}

/** Thrown when the wallet wasn't asked to send at all. */
export class NotSentError extends Error {}

export interface Unsettled {
  wallet: string;
  /** Null for a payment from the USD balance. */
  key: string | null;
  address: string;
  /** Exactly what the recipient gets. */
  recipientSats: number;
  feeSats: number;
  startedAt: number;
  triedAt: number;
  before: { sats: string; usd: string };
  /** Payments that were in the list before the send. */
  known: string[];
  /** The first and the latest check that count towards a new payment. */
  checks: number[];
}

/** What is left of a record that can't be read. */
export interface Damaged {
  wallet: string;
  /** When that was first seen. Null if it couldn't be saved. */
  damagedAt: number | null;
}
export type Kept = Unsettled | Damaged;

export const isDamaged = (record: Kept): record is Damaged => 'damagedAt' in record;

export type WayOut = 'checked' | 'last' | null;

export type OnchainResult =
  | { kind: 'sent'; payment: WalletPayment }
  | { kind: 'failed' }
  /** Nothing was sent. An unsettled payment, if there is one, stays. */
  | { kind: 'error'; message: string }
  | { kind: 'pending'; record: Kept }
  /** There is nothing unsettled any more. */
  | { kind: 'none' };

export interface RetryQuote<P> {
  key: string;
  feeSats: number;
  prepareResponse: P;
}

export interface OnchainSendTools {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** One at a time in all tabs. Null if another one has it. */
  lock<T>(name: string, work: () => Promise<T>): Promise<T | null>;
  now(): number;
  newKey(): string;
}

export const UNSETTLED_PREFIX = 'zapcooking_onchain_unsettled_';
export const CANT_SAVE_MESSAGE =
  "This payment can't be saved on this device, so nothing was sent just now. Free up some space and try again.";
const BUSY_MESSAGE = 'Another tab is using this wallet. Please try again in a moment.';
export const USD_RETRY_MESSAGE =
  'Trying again would now use your USD balance, which would be a second payment. Nothing was sent just now.';
export const ONCHAIN_PENDING_TITLE = 'On-chain payment still pending';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e ?? ''));

/** The SDK checks these two before the money moves. Any other answer may come after. */
const REFUSED_FIRST = /\bInvalid input: (The onchain fee rose to |Amount is below the minimum of )/;

export const usesUsd = (prepared: Prepared): boolean =>
  !!prepared.tokenIdentifier || !!prepared.conversionEstimate;

/** What a listed payment did to the balance. Null if it can't be told. */
export function effectOf(p: WalletPayment, usdToken: string): Balances | null {
  const total: Balances = { sats: 0n, usd: 0n };
  const add = (token: string | undefined, amount: bigint) => {
    if (!token) total.sats += amount;
    else if (token === usdToken) total.usd += amount;
  };

  const token = p.details?.metadata?.identifier;
  if ((p.method === 'token' || p.details?.type === 'token') && !token) return null;
  if (p.status !== 'failed') {
    // While pending, an outgoing one has left already, and an incoming one hasn't arrived.
    if (p.paymentType === 'send') add(token, -(BigInt(p.amount) + BigInt(p.fees)));
    else if (p.status === 'completed') add(token, BigInt(p.amount));
  }

  if (!p.conversionDetails) return total;
  const { status, conversions } = p.conversionDetails;
  if (status !== 'completed' || !conversions?.length) return null;
  for (const c of conversions) {
    // For any other provider, the payment itself is the only side in this wallet.
    if (c.provider !== 'amm') continue;
    if (c.status !== 'completed') return null;
    // The payment can be one of the two sides itself. It counts once. The
    // conversion's own fee is inside these amounts.
    const isPayment = (side: ConversionSide) =>
      side.asset.identifier === token && BigInt(side.amount) === BigInt(p.amount);
    if (!(p.paymentType === 'send' && isPayment(c.from)))
      add(c.from.asset.identifier, -BigInt(c.from.amount));
    if (!(p.paymentType === 'receive' && isPayment(c.to)))
      add(c.to.asset.identifier, BigInt(c.to.amount));
  }
  return total;
}

/** Whether the other payments since explain the balance exactly, in both currencies. */
export function explained(
  record: Unsettled,
  now: Balances,
  since: WalletPayment[],
  usdToken: string
): boolean {
  let sats = BigInt(record.before.sats);
  let usd = BigInt(record.before.usd);
  for (const p of since) {
    const effect = effectOf(p, usdToken);
    if (!effect) return false;
    sats += effect.sats;
    usd += effect.usd;
  }
  return sats === now.sats && usd === now.usd;
}

/** The payment without a key among the new ones: found, not there, or can't be told. */
export function findWithoutKey(
  record: Unsettled,
  since: WalletPayment[]
): WalletPayment | 'none' | 'unclear' {
  const sends = since.filter(
    (p) =>
      p.paymentType === 'send' &&
      p.method === 'withdraw' &&
      p.timestamp * 1000 >= record.startedAt - CLOCK_SLACK_MS
  );
  const ours = sends.filter((p) => {
    const amount = Number(p.amount);
    const address = p.details?.destinationAddress;
    if (address) return address === record.address && amount === record.recipientSats;
    return amount === record.recipientSats || amount === record.recipientSats + record.feeSats;
  });
  if (ours.length) return ours.find((p) => p.status !== 'failed') ?? ours[0];
  return sends.length ? 'unclear' : 'none';
}

/** When a new payment is possible whatever the checks say. Null if that isn't known. */
export function lastResortAt(record: Kept): number | null {
  const from = isDamaged(record) ? record.damagedAt : record.triedAt;
  return from === null ? null : from + LAST_RESORT_MS;
}

/** How a new payment can be started by now, if at all. */
export function wayOut(record: Kept, now: number): WayOut {
  const last = lastResortAt(record);
  const late = last !== null && now >= last ? 'last' : null;
  if (isDamaged(record)) return late;
  const [first, latest] = record.checks;
  if (latest !== undefined && latest - first >= CHECKS_APART_MS) return 'checked';
  return late;
}

const isTime = (value: unknown): value is number => Number.isFinite(value);
const isAmount = (value: unknown): value is number => isTime(value) && value >= 0;
const isBalance = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value);
const isListOf = (value: unknown, fits: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(fits);
const isText = (value: unknown) => typeof value === 'string' && value !== '';

/** Whether everything the rules need is there. More than that is fine: a newer version may add to it. */
function isWhole(r: Partial<Unsettled>, wallet: string): r is Unsettled {
  return (
    r.wallet === wallet &&
    (r.key === null || isText(r.key)) &&
    isText(r.address) &&
    isAmount(r.recipientSats) &&
    isAmount(r.feeSats) &&
    isTime(r.startedAt) &&
    isTime(r.triedAt) &&
    isBalance(r.before?.sats) &&
    isBalance(r.before?.usd) &&
    isListOf(r.known, isText) &&
    isListOf(r.checks, isTime)
  );
}

/** Reads a saved record. Anything that isn't a whole one is damaged, never nothing. */
function parse(text: string, wallet: string): Kept {
  let saved: Partial<Unsettled & Damaged> | null = null;
  try {
    saved = JSON.parse(text);
  } catch {
    // Damaged.
  }
  if (saved && isTime(saved.damagedAt)) return { wallet, damagedAt: saved.damagedAt };
  return saved && isWhole(saved, wallet) ? saved : { wallet, damagedAt: null };
}

export function createOnchainSends({ storage, lock, now, newKey }: OnchainSendTools) {
  const nameOf = (wallet: string) => UNSETTLED_PREFIX + wallet;

  /** Throws if the storage can't be used. */
  function look(wallet: string): Kept | null {
    const text = storage.getItem(nameOf(wallet));
    return text === null ? null : parse(text, wallet);
  }
  function read(wallet: string): Kept | null {
    try {
      return look(wallet);
    } catch {
      return null;
    }
  }
  /** False if it isn't there afterwards. */
  function save(record: Kept): boolean {
    const text = JSON.stringify(record);
    try {
      storage.setItem(nameOf(record.wallet), text);
      return storage.getItem(nameOf(record.wallet)) === text;
    } catch {
      return false;
    }
  }
  function forget(wallet: string) {
    try {
      storage.removeItem(nameOf(wallet));
    } catch {
      // It stays, and the next look at the wallet settles it.
    }
  }

  /** Notes when the damage was first seen: the 8 days count from there. */
  function mark({ wallet, damagedAt }: Damaged): Damaged {
    // As with `triedAt`, a clock that was ahead then doesn't count.
    const at = Math.min(damagedAt ?? Infinity, now());
    if (at === damagedAt) return { wallet, damagedAt };
    return save({ wallet, damagedAt: at }) ? { wallet, damagedAt: at } : { wallet, damagedAt };
  }

  /**
   * Runs with the record as it is by then, unless another tab is at work on it.
   * A damaged one stays pending, unless `damaged` does something else with it.
   */
  async function withRecord(
    wallet: string,
    work: (record: Unsettled | null) => Promise<OnchainResult>,
    damaged = (record: Damaged): OnchainResult => ({ kind: 'pending', record })
  ): Promise<OnchainResult> {
    let without = BUSY_MESSAGE;
    try {
      const result = await lock(nameOf(wallet), async () => {
        const found = look(wallet);
        return found && isDamaged(found) ? damaged(mark(found)) : work(found);
      });
      if (result) return result;
    } catch {
      without = CANT_SAVE_MESSAGE;
    }
    const record = read(wallet);
    return record ? { kind: 'pending', record } : { kind: 'error', message: without };
  }

  /** The wallet knows the payment, so nothing is unsettled any more. */
  function settle(wallet: string, payment: WalletPayment): OnchainResult {
    forget(wallet);
    return payment.status === 'failed' ? { kind: 'failed' } : { kind: 'sent', payment };
  }

  /** The balance and the list as they were at one moment. */
  async function snapshot<P extends Prepared>(wallet: OnchainWallet<P>, from: number) {
    let before = await wallet.balances();
    for (let i = 0; i < 3; i++) {
      const listed = await wallet.paymentsSince(from);
      const after = await wallet.balances();
      if (after.sats === before.sats && after.usd === before.usd) return { before, listed };
      before = after;
    }
    throw new NotSentError('Your balance is still updating. Please try again in a moment.');
  }

  async function ask<P extends Prepared>(
    wallet: OnchainWallet<P>,
    record: Unsettled,
    prepared: P,
    firstTry: boolean
  ): Promise<OnchainResult> {
    let payment: WalletPayment;
    try {
      payment = await wallet.send(prepared, record.key ?? undefined);
    } catch (e) {
      const nothingSent =
        e instanceof NotSentError || (!!record.key && REFUSED_FIRST.test(message(e)));
      // On another try, no error says anything about the first one.
      if (!firstTry || !nothingSent) return { kind: 'pending', record };
      forget(wallet.identity);
      return { kind: 'error', message: message(e) };
    }
    return payment?.id ? settle(wallet.identity, payment) : { kind: 'pending', record };
  }

  /** Brings the wallet up to date and looks for the payment. */
  async function lookFor<P extends Prepared>(
    wallet: OnchainWallet<P>,
    found: Unsettled
  ): Promise<{ payment: WalletPayment } | { record: Unsettled }> {
    let counts = await wallet.sync().catch(() => false);
    let payment: WalletPayment | null = null;
    try {
      if (found.key) payment = await wallet.find(found.key);
      if (payment) return { payment };
      const from = Math.floor((found.startedAt - LISTED_BEFORE_MS) / 1000);
      const since = (await wallet.paymentsSince(from)).filter((p) => !found.known.includes(p.id));
      if (!found.key) {
        const answer = findWithoutKey(found, since);
        if (answer === 'unclear') counts = false;
        else if (answer !== 'none') return { payment: answer };
      }
      counts &&= explained(found, await wallet.balances(), since, wallet.usdToken);
    } catch {
      counts = false;
    }

    const at = now();
    // A clock that was ahead then would keep this locked for as long as it was.
    const record = { ...found, triedAt: Math.min(found.triedAt, at) };
    // Checks only count once enough time has passed, and only while they agree.
    if (!counts) record.checks = [];
    else if (at - record.triedAt >= QUIET_MS)
      record.checks = record.checks.length ? [record.checks[0], at] : [at];
    save(record);
    return { record };
  }

  return {
    read,

    /** Sends a prepared payment, unless an earlier one from this wallet is unsettled. */
    send<P extends Prepared>(
      wallet: OnchainWallet<P>,
      quote: { address: string; recipientSats: number; feeSats: number; prepareResponse: P },
      onSaved: (record: Unsettled) => void = () => {}
    ): Promise<OnchainResult> {
      return withRecord(wallet.identity, async (earlier) => {
        if (earlier) return { kind: 'pending', record: earlier };
        const { prepareResponse, ...payment } = quote;
        const at = now();
        let record: Unsettled;
        try {
          const { before, listed } = await snapshot(
            wallet,
            Math.floor((at - LISTED_BEFORE_MS) / 1000)
          );
          record = {
            ...payment,
            wallet: wallet.identity,
            key: usesUsd(prepareResponse) ? null : newKey(),
            startedAt: at,
            triedAt: at,
            before: { sats: String(before.sats), usd: String(before.usd) },
            // One that hasn't arrived yet still changes the balance later.
            known: listed
              .filter((p) => !(p.paymentType === 'receive' && p.status === 'pending'))
              .map((p) => p.id),
            checks: []
          };
        } catch (e) {
          return { kind: 'error', message: message(e) };
        }
        if (!save(record)) {
          forget(wallet.identity);
          return { kind: 'error', message: CANT_SAVE_MESSAGE };
        }
        onSaved(record);
        return ask(wallet, record, prepareResponse, true);
      });
    },

    /** Asks the wallet what happened to the unsettled payment. */
    check<P extends Prepared>(wallet: OnchainWallet<P>): Promise<OnchainResult> {
      return withRecord(wallet.identity, async (found) => {
        if (!found) return { kind: 'none' };
        const answer = await lookFor(wallet, found);
        return 'payment' in answer
          ? settle(wallet.identity, answer.payment)
          : { kind: 'pending', record: answer.record };
      });
    },

    /** Today's fee for the same payment: same address, same amount. */
    async quoteAgain<P extends Prepared>(
      wallet: OnchainWallet<P>
    ): Promise<{ kind: 'quote'; quote: RetryQuote<P> } | OnchainResult> {
      const record = read(wallet.identity);
      if (!record) return { kind: 'none' };
      if (isDamaged(record) || !record.key) return { kind: 'pending', record };
      try {
        const { feeQuote, prepareResponse } = await wallet.prepare(
          record.address,
          record.recipientSats
        );
        if (usesUsd(prepareResponse)) return { kind: 'error', message: USD_RETRY_MESSAGE };
        return {
          kind: 'quote',
          quote: { key: record.key, feeSats: feeQuote.fast.feeSats, prepareResponse }
        };
      } catch (e) {
        return { kind: 'error', message: message(e) };
      }
    },

    /** Sends the same payment again, under the same key. */
    sendAgain<P extends Prepared>(
      wallet: OnchainWallet<P>,
      { key, feeSats, prepareResponse }: RetryQuote<P>
    ): Promise<OnchainResult> {
      return withRecord(wallet.identity, async (found) => {
        if (!found) return { kind: 'none' };
        if (found.key !== key) return { kind: 'pending', record: found };
        if (usesUsd(prepareResponse)) return { kind: 'error', message: USD_RETRY_MESSAGE };
        const known = await wallet.find(key).catch(() => null);
        if (known) return settle(wallet.identity, known);
        const record: Unsettled = { ...found, feeSats, triedAt: now(), checks: [] };
        if (!save(record)) return { kind: 'error', message: CANT_SAVE_MESSAGE };
        return ask(wallet, record, prepareResponse, false);
      });
    },

    /**
     * Lets go of the unsettled payment, so a new one can be started. It looks
     * once more first, and only does it if `agreed`, the warning that was
     * confirmed, still fits.
     */
    startNew<P extends Prepared>(wallet: OnchainWallet<P>, agreed: WayOut): Promise<OnchainResult> {
      const letGo = (record: Kept): OnchainResult => {
        if (!agreed || wayOut(record, now()) !== agreed) return { kind: 'pending', record };
        forget(wallet.identity);
        return { kind: 'none' };
      };
      return withRecord(
        wallet.identity,
        async (found) => {
          if (!found) return { kind: 'none' };
          const answer = await lookFor(wallet, found);
          return 'payment' in answer
            ? settle(wallet.identity, answer.payment)
            : letGo(answer.record);
        },
        letGo
      );
    }
  };
}

/** The record is kept on this device, for the wallet and not for the account. */
export const onchainSends = createOnchainSends({
  storage: {
    getItem: (name) => localStorage.getItem(name),
    setItem: (name, value) => localStorage.setItem(name, value),
    removeItem: (name) => localStorage.removeItem(name)
  },
  lock: async (name, work) =>
    await navigator.locks.request(name, { ifAvailable: true }, async (held) =>
      held ? await work() : null
    ),
  now: () => Date.now(),
  newKey: () => crypto.randomUUID()
});
