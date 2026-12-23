/** Asks our server whether an invoice is paid until it says yes, and copes with a server that fails. */

export const ASK_EVERY_MS = 3000;
/** The wait after a server error, and once the payment window is closed. */
export const ASK_SLOWLY_MS = 15000;
/** The longest a new payment waits for the answer about the one before it. */
export const WAIT_FOR_EARLIER_MS = 10000;
const MINUTE_MS = 60 * 1000;

/**
 * When to stop asking: 10 minutes after the invoice ends, or in 24 hours if its end is unknown.
 * `invoiceExpiresAt` is in seconds. The answer's own date is used as "now", so that a device
 * with a wrong clock doesn't stop too early.
 */
export function askUntil(invoiceExpiresAt: unknown, answeredAt: string | null): number {
  if (typeof invoiceExpiresAt !== 'number' || !(invoiceExpiresAt > 0)) {
    return Date.now() + 24 * 60 * MINUTE_MS;
  }
  const serverNow = Date.parse(answeredAt ?? '') || Date.now();
  return Date.now() + (invoiceExpiresAt * 1000 - serverNow) + 10 * MINUTE_MS;
}

export interface PaymentPolling {
  /** Ask right away, for example when the wallet says it has paid. Never rejects. */
  askNow(): Promise<void>;
  /** Ask right away and wait for the answer, but not too long. A later answer still counts. */
  askBeforeNewPayment(): Promise<void>;
  /** A new payment takes over: ask no more, but an answer still on its way counts. */
  replaced(): void;
  /** The payment window is closed. The invoice may still have been paid, so keep asking, slowly. */
  windowClosed(): void;
  stop(): void;
}

/**
 * 200 with `success` ends it and calls `onPaid` once. 402 (not paid yet), a 5xx or a lost
 * connection is asked again. Any other 4xx ends it, and so does the time `until`, after one last
 * ask. The page calls `stop` when it is left.
 */
export function pollForPayment(
  ask: () => Promise<Response>,
  onPaid: () => void,
  until: number
): PaymentPolling {
  let stopped = false;
  let closed = false;
  let notBefore = 0;

  const timer = setInterval(() => {
    const last = Date.now() >= until;
    if (last) clearInterval(timer);
    if (last || Date.now() >= notBefore) void check();
  }, ASK_EVERY_MS);

  function stop() {
    stopped = true;
    clearInterval(timer);
  }

  async function check() {
    if (stopped) return;
    if (closed) notBefore = Date.now() + ASK_SLOWLY_MS;
    try {
      const response = await ask();
      if (response.ok) {
        const data = await response.json();
        if (!data.success || stopped) return;
        stop();
        onPaid();
      } else if (response.status >= 500) {
        notBefore = Date.now() + ASK_SLOWLY_MS;
      } else if (response.status !== 402) {
        stop();
      }
    } catch {
      // Lost connection: ask again.
    }
  }

  return {
    askNow: check,
    askBeforeNewPayment: () =>
      Promise.race([check(), new Promise<void>((done) => setTimeout(done, WAIT_FOR_EARLIER_MS))]),
    replaced: () => clearInterval(timer),
    windowClosed: () => {
      closed = true;
    },
    stop
  };
}
