import { writable, type Readable } from 'svelte/store';
import { PENDING_MESSAGE, type PaymentResult } from '$lib/wallet/paymentOutcome';
import { CheckoutStopped, noticeFrom, type CheckoutNotice } from './checkoutNotice';

/**
 * Paying for a membership with Lightning: the sequence behind the three
 * checkout pages.
 *
 * A member whose Zap Cooking wallet can pay here (NWC or Spark) pays from it
 * in one press. Everyone else gets the payment window, and so does a member
 * whose wallet couldn't pay.
 *
 * A retry must never pay twice. An invoice can only be paid once, so there is
 * never a second one while the first might still be paid:
 *   - the invoice is remembered (per account, across reloads and tabs), and
 *     pressing again uses the same one;
 *   - once a wallet has been told to pay, nothing else can be bought (another
 *     plan, or by card) until our server sees the payment, the wallet clearly
 *     says no, or the invoice has expired unpaid;
 *   - a wallet is only told to pay, and the window only opened, for the invoice
 *     that's still remembered: another tab may have moved on to another plan,
 *     or to paying by card;
 *   - before a new invoice, the server is asked about the last one.
 *
 * What this can't see is someone paying the window's invoice from another
 * device and then choosing another plan before that payment has landed.
 *
 * Only our server decides that a membership is paid. What a wallet or the
 * payment window says is never enough.
 */

export type CheckoutProduct = 'cook' | 'pro' | 'genesis';

export interface CheckoutOptions {
  period?: 'annual' | 'monthly';
  promoCode?: string;
  /** The sats shown next to the button, or null if there was no price. */
  shownSats: number | null;
  description: string;
}

export interface PaymentAttempt {
  pubkey: string;
  product: CheckoutProduct;
  period?: 'annual' | 'monthly';
  promoCode?: string;
  invoice: string;
  paymentHash?: string;
  receiveRequestId: string;
  amountSats: number | null;
  discountedUsdAmount: number | null;
  /** By this device's clock, in ms. */
  expiresAt: number;
  /** A wallet was told to pay and hasn't clearly said no. */
  maybeSent: boolean;
  /** They chose to pay by card instead. Only pressing Pay again brings it back. */
  withdrawn?: boolean;
}

export interface CheckoutState {
  /** Working, or waiting for the payment: the page's button is off. */
  busy: boolean;
  /** There is an invoice and we're waiting for it to be paid. */
  waiting: boolean;
  notice: string | null;
  error: string | null;
  /** Offer the payment window for the same invoice. */
  offerWindow: boolean;
  /** Show this instead of a way to pay. Only for the account it is about. */
  stopped: { pubkey: string; notice: CheckoutNotice } | null;
}

export interface CheckoutDeps {
  fetch: typeof fetch;
  /**
   * Signs the invoice request as the member, or null if they can't or won't.
   * Only a signed request is told that their card already renews.
   */
  authorize?: (url: string, body: string) => Promise<string | null>;
  currentPubkey: () => string;
  wallet: {
    canPay: () => boolean;
    connect: () => Promise<boolean>;
    pay: (
      invoice: string,
      details: { amount?: number; description: string }
    ) => Promise<PaymentResult>;
  };
  openPaymentWindow: (params: {
    invoice: string;
    onPaid: () => void;
    onCancelled: () => void;
  }) => Promise<{ setPaid: (response: { preimage: string }) => void; close: () => void }>;
  /** The server confirmed it: go to the confirmation page. */
  onConfirmed: (url: string, attempt: PaymentAttempt, subscriptionEnd?: string) => void;
  /** The invoice's real price, to show in place of the estimate. */
  onInvoice?: (attempt: PaymentAttempt) => void;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  locks?: Pick<LockManager, 'request'>;
}

export const EXPIRED_MESSAGE = 'That invoice expired. Please try again.';
export const NO_ANSWER_MESSAGE =
  "Your wallet didn't answer. The invoice is still good — pay it another way.";
export const WINDOW_FAILED_MESSAGE =
  "Couldn't open the payment window. Tap again to retry the same invoice.";
export const CHECK_FAILED_MESSAGE = "Couldn't check your last payment. Please try again.";
export const REPLACED_MESSAGE =
  'Another payment was started in a different tab. Please check there first.';

const POLL_MS = 3_000;
const CHECK_TIMEOUT_MS = 15_000;
const WALLET_TIMEOUT_MS = 30_000;
/** Don't hand out an invoice with less time than this left. */
const MIN_TIME_LEFT_MS = 60_000;
/** Only if the server doesn't say; it asks for 30 minutes. */
const DEFAULT_LIFE_MS = 30 * 60_000;
/** A payment made at the last second may reach our server a little late. */
const SETTLE_MS = 2 * 60_000;
/** The price may move this much between page and invoice before we ask again. */
const PRICE_TOLERANCE = 0.01;

const IDLE: CheckoutState = {
  busy: false,
  waiting: false,
  notice: null,
  error: null,
  offerWindow: false,
  stopped: null
};

const keyFor = (pubkey: string) => `zapcooking_membership_payment:${pubkey}`;

/** For a browser that blocks storage: good until the tab closes. */
const inMemory = new Map<string, string>();

/** NIP-47 answers that mean the wallet did not pay. */
const CLEAR_NO = new Set([
  'RATE_LIMITED',
  'NOT_IMPLEMENTED',
  'INSUFFICIENT_BALANCE',
  'QUOTA_EXCEEDED',
  'RESTRICTED',
  'UNAUTHORIZED',
  'PAYMENT_FAILED'
]);

/**
 * Did the wallet clearly say that nothing was paid? A thrown error isn't
 * enough: it can come after the payment left (a dropped connection, or a
 * balance refresh that failed), so anything unclear counts as maybe paid.
 */
export function clearlyNotPaid(result: PaymentResult): boolean {
  if (result.status === 'unavailable') return true;
  if (result.status !== 'failed') return false;
  if (result.code) return CLEAR_NO.has(result.code);
  return /insufficient|no sats were sent/i.test(result.error ?? '');
}

type Paid = { kind: 'paid'; url: string; subscriptionEnd?: string };
type Check =
  | Paid
  | { kind: 'unpaid' }
  /** The server said no for good, e.g. every founder spot is taken. */
  | { kind: 'refused'; message: string }
  /** It was paid, but there is no membership to show for it. */
  | { kind: 'stopped'; notice: CheckoutNotice }
  /** Dealt with before, so it's no reason to stop a new payment. */
  | { kind: 'ended' }
  | { kind: 'unknown' };

export interface LightningCheckout extends Readable<CheckoutState> {
  pay: (options: CheckoutOptions) => Promise<void>;
  /** Open the payment window for the invoice we're waiting on. */
  openWindow: () => Promise<void>;
  /** Paid, but we couldn't confirm the membership: ask about that same payment again. */
  recheck: () => Promise<void>;
  /** On page load: pick up a payment that was still going through. */
  resume: () => Promise<void>;
  /** Before paying by card: false if a Lightning payment is done or may still land. */
  clearToPayAnotherWay: () => Promise<boolean>;
  /** The plan or code on the page changed: don't offer an invoice for the old one. */
  optionsChanged: (period: CheckoutOptions['period'], promoCode: string | undefined) => void;
  destroy: () => void;
}

export function createLightningCheckout(
  product: CheckoutProduct,
  deps: CheckoutDeps
): LightningCheckout {
  const { subscribe, set } = writable<CheckoutState>({ ...IDLE });
  let state: CheckoutState = { ...IDLE };
  let current: PaymentAttempt | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let checking: Promise<Check> | null = null;
  let paymentWindow: Awaited<ReturnType<CheckoutDeps['openPaymentWindow']>> | null = null;
  let confirmed = false;
  let destroyed = false;
  let windowOpen = false;
  /** Invoices the payment window said were paid: a wallet's "no" can't undo that. */
  const paidInWindow = new Set<string>();
  /** Goes up on each press, so a slower, older step can't overwrite it. */
  let press = 0;

  function update(change: Partial<CheckoutState>) {
    if (destroyed) return;
    state = { ...state, ...change };
    set(state);
  }

  // --- The remembered invoice ---

  function load(pubkey: string): PaymentAttempt | null {
    let raw: string | null = null;
    try {
      raw = deps.storage?.getItem(keyFor(pubkey)) ?? null;
    } catch {
      // Storage blocked: fall through to memory.
    }
    raw ??= inMemory.get(keyFor(pubkey)) ?? null;
    if (!raw) return null;
    try {
      const saved = JSON.parse(raw) as PaymentAttempt;
      return saved.invoice && saved.receiveRequestId ? saved : null;
    } catch {
      return null;
    }
  }

  function save(attempt: PaymentAttempt) {
    const raw = JSON.stringify(attempt);
    try {
      if (!deps.storage) throw new Error('no storage');
      deps.storage.setItem(keyFor(attempt.pubkey), raw);
      inMemory.delete(keyFor(attempt.pubkey));
    } catch {
      inMemory.set(keyFor(attempt.pubkey), raw);
    }
  }

  /** Only if this is still the remembered one: another tab may have moved on. */
  function forget(attempt: PaymentAttempt) {
    if (load(attempt.pubkey)?.receiveRequestId !== attempt.receiveRequestId) return;
    inMemory.delete(keyFor(attempt.pubkey));
    try {
      deps.storage?.removeItem(keyFor(attempt.pubkey));
    } catch {
      // Nothing was stored.
    }
  }

  function markSent(attempt: PaymentAttempt, maybeSent: boolean) {
    attempt.maybeSent = maybeSent;
    if (load(attempt.pubkey)?.receiveRequestId === attempt.receiveRequestId) save(attempt);
  }

  // --- Our server ---

  const api = (p: CheckoutProduct) => (p === 'genesis' ? '/api/genesis' : '/api/membership');

  async function post(
    url: string,
    body: unknown,
    opts: { signal?: AbortSignal; signed?: boolean } = {}
  ) {
    const text = JSON.stringify(body);
    const authorization = opts.signed ? await deps.authorize?.(url, text) : null;
    return deps.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {})
      },
      body: text,
      signal: opts.signal
    });
  }

  async function errorOf(response: Response): Promise<string> {
    const data = await response.json().catch(() => null);
    return data?.error || `Server error: ${response.status} ${response.statusText}`;
  }

  async function check(attempt: PaymentAttempt): Promise<Check> {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
    try {
      const response = await post(
        `${api(attempt.product)}/verify-lightning-payment`,
        {
          receiveRequestId: attempt.receiveRequestId,
          paymentHash: attempt.paymentHash,
          pubkey: attempt.pubkey,
          ...(attempt.product === 'genesis'
            ? {}
            : { tier: attempt.product, period: attempt.period })
        },
        { signal: abort.signal }
      );
      if (response.ok) {
        const data = await response.json();
        if (!data.success && !data.verified) return { kind: 'unknown' };
        return {
          kind: 'paid',
          url: confirmationUrl(attempt.product, data),
          subscriptionEnd: data.subscriptionEnd
        };
      }
      const notice = noticeFrom(
        await response
          .clone()
          .json()
          .catch(() => null)
      );
      if (notice?.kind === 'ended') return { kind: 'ended' };
      if (notice) return { kind: 'stopped', notice };
      // 402: not paid yet. 404: the server no longer has it (or, just after it
      // was made, doesn't have it everywhere yet).
      if (response.status === 402 || response.status === 404) return { kind: 'unpaid' };
      if (response.status === 400 || response.status === 403) {
        return { kind: 'refused', message: await errorOf(response) };
      }
      return { kind: 'unknown' };
    } catch {
      return { kind: 'unknown' };
    } finally {
      clearTimeout(timeout);
    }
  }

  function confirmationUrl(
    paidFor: CheckoutProduct,
    data: {
      nip05?: string;
      nip05Username?: string;
      founderNumber?: number;
      canChooseName?: boolean;
    }
  ): string {
    const params = new URLSearchParams({ payment_method: 'lightning', tier: paidFor });
    if (paidFor === 'genesis') params.set('founder_number', data.founderNumber?.toString() || '');
    if (data.nip05) params.set('nip05', data.nip05);
    if (data.nip05Username) params.set('nip05_username', data.nip05Username);
    if (data.canChooseName === false) params.set('can_choose_name', 'false');
    return `/membership/confirmation?${params.toString()}`;
  }

  async function createInvoice(pubkey: string, options: CheckoutOptions): Promise<PaymentAttempt> {
    const response = await post(
      `${api(product)}/create-lightning-invoice`,
      {
        pubkey,
        promoCode: options.promoCode,
        ...(product === 'genesis' ? {} : { tier: product, period: options.period })
      },
      { signed: product !== 'genesis' }
    );
    if (!response.ok) {
      const notice = noticeFrom(
        await response
          .clone()
          .json()
          .catch(() => null)
      );
      if (notice) throw new CheckoutStopped(notice);
      throw new Error(await errorOf(response));
    }
    const data = await response.json();
    if (!data.invoice || !data.receiveRequestId) {
      throw new Error('Failed to create Lightning invoice');
    }
    // Count the time left from the server's clock: this device's may be wrong.
    const serverNow = Date.parse(response.headers.get('date') ?? '') || Date.now();
    return {
      pubkey,
      product,
      period: options.period,
      promoCode: options.promoCode,
      invoice: data.invoice,
      paymentHash: data.paymentHash,
      receiveRequestId: data.receiveRequestId,
      amountSats: typeof data.amountSats === 'number' ? data.amountSats : null,
      discountedUsdAmount:
        typeof data.discountedUsdAmount === 'number' ? data.discountedUsdAmount : null,
      expiresAt: Date.now() + (data.expiresAt * 1000 - serverNow || DEFAULT_LIFE_MS),
      maybeSent: false
    };
  }

  // --- Waiting for it to be paid ---

  const isOver = (attempt: PaymentAttempt) => Date.now() > attempt.expiresAt + SETTLE_MS;

  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function confirm(attempt: PaymentAttempt, { url, subscriptionEnd }: Paid) {
    if (confirmed || destroyed) return;
    if (deps.currentPubkey() !== attempt.pubkey) return update(IDLE);
    confirmed = true;
    stopPolling();
    forget(attempt);
    paymentWindow?.setPaid({ preimage: 'strike-confirmed' });
    deps.onConfirmed(url, attempt, subscriptionEnd);
  }

  /** Paid, but with no membership yet: no more asking by itself, and no way to pay again. */
  function stop(attempt: PaymentAttempt, notice: CheckoutNotice) {
    stopPolling();
    current = attempt;
    markSent(attempt, true);
    windowOpen = false;
    update({ ...IDLE, stopped: { pubkey: attempt.pubkey, notice } });
    paymentWindow?.close();
    paymentWindow = null;
  }

  /** Nothing is left to do about this payment: open checkout as normal. */
  function reopen(attempt: PaymentAttempt) {
    stopPolling();
    forget(attempt);
    current = null;
    windowOpen = false;
    update(IDLE);
    paymentWindow?.close();
    paymentWindow = null;
  }

  /** Ask the server about the current invoice, one question at a time. */
  async function checkCurrent() {
    const attempt = current;
    if (!attempt || confirmed || destroyed || checking) return;
    if (deps.currentPubkey() !== attempt.pubkey) {
      // Someone else signed in. The invoice stays remembered for its owner.
      press++;
      stopPolling();
      current = null;
      update(IDLE);
      return;
    }
    checking = check(attempt);
    const answer = await checking;
    checking = null;
    if (attempt !== current || confirmed || destroyed) return;
    if (answer.kind === 'paid') {
      confirm(attempt, answer);
    } else if (answer.kind === 'stopped') {
      stop(attempt, answer.notice);
    } else if (answer.kind === 'ended') {
      reopen(attempt);
    } else if (answer.kind === 'refused') {
      stopPolling();
      update({ ...IDLE, error: answer.message });
    } else if (answer.kind === 'unpaid' && isOver(attempt)) {
      stopPolling();
      forget(attempt);
      current = null;
      update({ ...IDLE, error: EXPIRED_MESSAGE });
    }
  }

  function watch(attempt: PaymentAttempt) {
    stopPolling();
    current = attempt;
    timer = setInterval(() => void checkCurrent(), POLL_MS);
  }

  function waitForSent(attempt: PaymentAttempt) {
    watch(attempt);
    update({
      busy: true,
      waiting: true,
      error: null,
      notice: PENDING_MESSAGE,
      offerWindow: Date.now() < attempt.expiresAt
    });
  }

  type Last =
    | { kind: 'none' }
    | { kind: 'unpaid' | 'unknown'; attempt: PaymentAttempt }
    /** Handled here: confirmed, still going through, or refused. */
    | { kind: 'handled' };

  /** What became of the last invoice. Asked before anything new is paid. */
  async function settleLast(pubkey: string): Promise<Last> {
    const attempt = load(pubkey);
    if (!attempt) return { kind: 'none' };
    const answer = await check(attempt);
    if (destroyed) return { kind: 'handled' };
    if (answer.kind === 'paid') {
      confirm(attempt, answer);
      return { kind: 'handled' };
    }
    if (answer.kind === 'stopped') {
      stop(attempt, answer.notice);
      return { kind: 'handled' };
    }
    if (answer.kind === 'refused') {
      update({ ...IDLE, error: answer.message });
      return { kind: 'handled' };
    }
    if (answer.kind === 'ended' || (answer.kind === 'unpaid' && isOver(attempt))) {
      forget(attempt);
      return { kind: 'none' };
    }
    // Another tab may have paid with it while we were asking.
    if (attempt.maybeSent || load(pubkey)?.maybeSent) {
      attempt.maybeSent = true;
      waitForSent(attempt);
      return { kind: 'handled' };
    }
    return { kind: answer.kind, attempt };
  }

  // --- Paying ---

  async function pay(options: CheckoutOptions) {
    const pubkey = deps.currentPubkey();
    if (!pubkey || state.busy || confirmed) return;
    const mine = ++press;
    stopPolling();
    current = null;
    update({ ...IDLE, busy: true });
    try {
      // One tab at a time, so two can't each make an invoice.
      const attempt = await oneAtATime(pubkey, async () => {
        const last = await settleLast(pubkey);
        if (last.kind === 'handled') return null;
        if (last.kind !== 'none') {
          const sameThing =
            last.attempt.product === product &&
            last.attempt.period === options.period &&
            last.attempt.promoCode === options.promoCode;
          if (sameThing && last.attempt.expiresAt - Date.now() > MIN_TIME_LEFT_MS) {
            const again = { ...last.attempt, withdrawn: false };
            save(again);
            return again;
          }
          if (last.kind === 'unknown') throw new Error(CHECK_FAILED_MESSAGE);
        }
        const made = await createInvoice(pubkey, options);
        save(made);
        return made;
      });
      if (!attempt || mine !== press || destroyed) return;
      deps.onInvoice?.(attempt);
      watch(attempt);
      update({ waiting: true });
      if (deps.wallet.canPay() && priceAsShown(attempt, options.shownSats)) {
        await payFromWallet(attempt, options.description, mine);
      } else {
        await openWindow();
      }
    } catch (err) {
      if (mine !== press) return;
      if (err instanceof CheckoutStopped) {
        update({ ...IDLE, stopped: { pubkey, notice: err.notice } });
        return;
      }
      console.error('[Membership checkout] Lightning payment failed:', err);
      update({
        ...IDLE,
        error: err instanceof Error ? err.message : 'Failed to create Lightning invoice'
      });
    }
  }

  function oneAtATime<T>(pubkey: string, work: () => Promise<T>): Promise<T> {
    return deps.locks ? (deps.locks.request(keyFor(pubkey), work) as Promise<T>) : work();
  }

  /**
   * One press spends the money, so it must be the price on the page. If not
   * (or no price was shown), the payment window shows the amount first.
   */
  function priceAsShown(attempt: PaymentAttempt, shownSats: number | null): boolean {
    if (!shownSats || !attempt.amountSats) return false;
    return attempt.amountSats <= shownSats * (1 + PRICE_TOLERANCE);
  }

  async function payFromWallet(attempt: PaymentAttempt, description: string, mine: number) {
    const stillHere = () =>
      mine === press &&
      attempt === current &&
      !destroyed &&
      !confirmed &&
      deps.currentPubkey() === attempt.pubkey;

    // Connect first: until the wallet is asked to pay, nothing can be sent.
    const connected = await within(
      deps.wallet.connect().catch(() => false),
      WALLET_TIMEOUT_MS
    );
    if (!stillHere()) return;
    if (!connected) {
      update({ busy: false, waiting: false, error: NO_ANSWER_MESSAGE, offerWindow: true });
      return;
    }

    let payment: Promise<PaymentResult> | null = null;
    await oneAtATime(attempt.pubkey, async () => {
      if (!stillHere()) return;
      // Another tab may have just paid with this same invoice, or moved on from it.
      if (!isRemembered(attempt)) return showReplaced(attempt);
      if (load(attempt.pubkey)?.maybeSent) {
        attempt.maybeSent = true;
        waitForSent(attempt);
        return;
      }
      markSent(attempt, true);
      payment = deps.wallet
        .pay(attempt.invoice, { amount: attempt.amountSats ?? undefined, description })
        .catch((e): PaymentResult => ({ success: false, status: 'failed', error: String(e) }))
        .then((result) => {
          // Recorded however late it comes, and even if the page is gone.
          if (clearlyNotPaid(result) && !paidInWindow.has(attempt.invoice)) {
            markSent(attempt, false);
          }
          return result;
        });
    });
    if (payment) await followPayment(payment, attempt, stillHere);
  }

  /** Show what the wallet says. Not under the lock: the answer can take long. */
  async function followPayment(
    payment: Promise<PaymentResult>,
    attempt: PaymentAttempt,
    stillHere: () => boolean
  ) {
    const show = (result: PaymentResult | null) => {
      if (!stillHere() || windowOpen || result?.status === 'completed') return;
      if (result && clearlyNotPaid(result)) {
        update({
          busy: false,
          waiting: false,
          notice: null,
          error: result.error || 'Payment failed',
          offerWindow: true
        });
      } else {
        update({ notice: PENDING_MESSAGE, offerWindow: true });
      }
    };

    const result = await within(payment, WALLET_TIMEOUT_MS);
    show(result);
    if (!result) {
      void payment.then((late) => {
        // Done after all: take the offer back. The server confirms it.
        if (late.status === 'completed' && stillHere()) {
          update({ notice: null, offerWindow: false });
        } else show(late);
      });
    }
  }

  /** Nothing has replaced this invoice, in this tab or another. */
  function isRemembered(attempt: PaymentAttempt): boolean {
    const last = load(attempt.pubkey);
    return last?.receiveRequestId === attempt.receiveRequestId && !last.withdrawn;
  }

  /** Another tab moved on from this invoice: don't pay it, and say why. */
  function showReplaced(attempt: PaymentAttempt) {
    const other = load(attempt.pubkey);
    if (other?.maybeSent) return waitForSent(other);
    update({ ...IDLE, error: REPLACED_MESSAGE });
  }

  async function openWindow() {
    const attempt = current;
    if (!attempt || confirmed || destroyed) return;
    if (Date.now() >= attempt.expiresAt) {
      update({ offerWindow: false, ...(attempt.maybeSent ? {} : { error: EXPIRED_MESSAGE }) });
      return;
    }
    const offered = state.offerWindow;
    windowOpen = true;
    update({ busy: true, waiting: true, error: null, notice: null, offerWindow: false });
    try {
      const stillGood = await oneAtATime(attempt.pubkey, async () => isRemembered(attempt));
      if (attempt !== current || confirmed || destroyed) {
        windowOpen = false;
        return;
      }
      if (!stillGood) {
        windowOpen = false;
        return showReplaced(attempt);
      }
      const handle = await deps.openPaymentWindow({
        invoice: attempt.invoice,
        onPaid: () => {
          if (confirmed || state.stopped) return;
          paidInWindow.add(attempt.invoice);
          markSent(attempt, true);
          void checkCurrent();
        },
        onCancelled: () => {
          windowOpen = false;
          if (confirmed || state.stopped || attempt !== current) return;
          if (attempt.maybeSent) {
            waitForSent(attempt);
          } else {
            // Keep asking the server: they may have paid from another device.
            update({
              busy: false,
              waiting: false,
              error: 'Payment cancelled',
              offerWindow: offered
            });
          }
        }
      });
      // The server may have answered while the window was still opening.
      if (state.stopped) return handle.close();
      paymentWindow = handle;
      if (confirmed) handle.setPaid({ preimage: 'strike-confirmed' });
    } catch (err) {
      windowOpen = false;
      console.error('[Membership checkout] Payment window failed:', err);
      if (confirmed || attempt !== current) return;
      if (attempt.maybeSent) waitForSent(attempt);
      else {
        update({
          busy: false,
          waiting: false,
          error: WINDOW_FAILED_MESSAGE,
          offerWindow: offered
        });
      }
    }
  }

  async function resume() {
    const pubkey = deps.currentPubkey();
    const attempt = pubkey ? load(pubkey) : null;
    if (!attempt || state.busy) return;
    const mine = press;
    if (attempt.maybeSent && !isOver(attempt)) {
      waitForSent(attempt);
      await checkCurrent();
      return;
    }
    const answer = await check(attempt);
    if (mine !== press || destroyed || deps.currentPubkey() !== pubkey) return;
    if (answer.kind === 'paid') confirm(attempt, answer);
    else if (answer.kind === 'stopped') stop(attempt, answer.notice);
    else if (answer.kind === 'ended' || (answer.kind === 'unpaid' && isOver(attempt))) {
      forget(attempt);
    }
  }

  async function recheck() {
    const attempt = current;
    if (!attempt || !state.stopped || state.busy || confirmed) return;
    if (deps.currentPubkey() !== attempt.pubkey) return;
    update({ busy: true });
    const answer = await check(attempt);
    if (attempt !== current || destroyed) return;
    if (answer.kind === 'paid') confirm(attempt, answer);
    else if (answer.kind === 'stopped') stop(attempt, answer.notice);
    else if (answer.kind === 'ended') reopen(attempt);
    // No better answer. What we know, that it was paid, stays on the page.
    else update({ busy: false });
  }

  async function clearToPayAnotherWay() {
    const pubkey = deps.currentPubkey();
    if (!pubkey || state.busy || confirmed) return false;
    press++;
    stopPolling();
    current = null;
    update({ ...IDLE, busy: true });
    return oneAtATime(pubkey, async () => {
      const last = await settleLast(pubkey);
      if (last.kind === 'handled') return false;
      if (last.kind === 'unknown') {
        update({ ...IDLE, error: CHECK_FAILED_MESSAGE });
        return false;
      }
      // A wallet still connecting in another tab must not pay it as well.
      if (last.kind === 'unpaid') save({ ...last.attempt, withdrawn: true });
      update(IDLE);
      return true;
    });
  }

  return {
    subscribe,
    pay,
    openWindow,
    resume,
    recheck,
    clearToPayAnotherWay,
    optionsChanged(period, promoCode) {
      if (!current || state.busy || !state.offerWindow) return;
      if (current.period !== period || current.promoCode !== promoCode) {
        update({ offerWindow: false, error: null });
      }
    },
    destroy() {
      destroyed = true;
      stopPolling();
    }
  };
}

/** The promise's value, or null if it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
