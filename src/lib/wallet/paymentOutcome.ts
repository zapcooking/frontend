/**
 * What a payment attempt actually did, for every wallet kind.
 *
 * A zap is "sent" only when the wallet confirms the payment completed.
 * Anything else is reported as such, never as success:
 *   - 'unavailable': no wallet usable on this site; nothing was attempted
 *   - 'failed': the wallet says the payment failed; no money moved
 *   - 'pending': the payment may still complete (Breez still in flight
 *     after its completion wait, an NWC request that timed out, a wallet
 *     that answered without a preimage, or an answer that doesn't say what
 *     happened). Callers must not retry or offer another payment method:
 *     that could pay twice.
 *
 * Pure (no wallet imports) so the rules are testable.
 */

export type PaymentStatus = 'completed' | 'pending' | 'failed' | 'unavailable';

export interface PaymentResult {
  success: boolean;
  status: PaymentStatus;
  preimage?: string;
  error?: string;
  /** The wallet's own error code when it sent one (NIP-47 `error.code`). */
  code?: string;
}

export const NO_WALLET_MESSAGE = 'No wallet connected';
export const PENDING_MESSAGE = 'Payment still pending, check your wallet';

/** Seconds Breez waits for a Lightning payment to complete before returning. */
export const BREEZ_COMPLETION_TIMEOUT_SECS = 30;

const HEX64 = /^[0-9a-f]{64}$/i;

export function completed(preimage: string): PaymentResult {
  return { success: true, status: 'completed', preimage };
}

export function failed(error: string): PaymentResult {
  return { success: false, status: 'failed', error: error || 'Payment failed' };
}

export function pending(): PaymentResult {
  return { success: false, status: 'pending', error: PENDING_MESSAGE };
}

export function unavailable(error = NO_WALLET_MESSAGE): PaymentResult {
  return { success: false, status: 'unavailable', error };
}

/**
 * A Breez (Spark SDK) send result: the SDK's `{ payment }` (or the payment
 * itself). Decided by `payment.status`; the preimage comes from the
 * Lightning HTLC details. A completed Spark-to-Spark transfer has no
 * Lightning preimage and is still completed.
 */
export function fromBreez(result: unknown): PaymentResult {
  const r = result as { payment?: unknown } | null | undefined;
  const payment = (r && typeof r === 'object' && 'payment' in r ? r.payment : r) as
    | {
        status?: string;
        details?: { type?: string; htlcDetails?: { preimage?: string } };
      }
    | null
    | undefined;
  if (!payment || typeof payment !== 'object') return pending();
  switch (payment.status) {
    case 'completed':
      return completed(
        payment.details?.type === 'lightning' ? payment.details.htlcDetails?.preimage || '' : ''
      );
    case 'failed':
      return failed('The payment failed. No sats were sent.');
    default:
      return pending();
  }
}

/** An NWC / WebLN answer: completed only with a real preimage. */
export function fromPreimage(preimage: unknown): PaymentResult {
  return typeof preimage === 'string' && HEX64.test(preimage) ? completed(preimage) : pending();
}

/**
 * The request went out, and what came back doesn't say what happened to it.
 * Only thrown once a send has started; keeps the original message and code.
 */
export class UnclearAnswerError extends Error {
  code?: string;
  constructor(cause: unknown) {
    super(errorText(cause), { cause });
    this.name = 'UnclearAnswerError';
    const code = errorCode(cause);
    if (code) this.code = code;
  }
}

/** Errors that say the connection or the wait ended, not that the payment was refused. */
const UNCLEAR = new RegExp(
  [
    'deadline ?exceeded',
    'context cancell?ed',
    'in transition',
    '(network|transport|service connectivity) ?error',
    '\\bconnect error',
    'transport is closing',
    'connection (was )?(error|closed|reset|refused|lost|failed|aborted)',
    '(failed|unable) to (connect|fetch)',
    'error sending request',
    // Safari's words for a request that broke off.
    '\\bload failed\\b',
    '\\bEOF\\b'
  ].join('|'),
  'i'
);

/**
 * An error from a wallet that was already asked to pay. Unclear ones become
 * an UnclearAnswerError; a clear refusal comes back as it was. Never use it
 * for a step before the send: that one can safely be tried again.
 */
export function errorAfterSend(err: unknown): unknown {
  return UNCLEAR.test(errorText(err)) ? new UnclearAnswerError(err) : err;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  const { message, variant } = (err ?? {}) as { message?: unknown; variant?: unknown };
  return String(message ?? variant ?? err ?? '');
}

/** The wallet's own error code, when the error carries one. */
function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code ? code : undefined;
}

/**
 * An error thrown mid-payment. After a timeout or an unclear answer the
 * payment may still go through, so it's pending, never failed. The wallet's
 * own error code (as the NWC client sets it) rides along.
 */
export function fromError(err: unknown): PaymentResult {
  const msg = errorText(err);
  const raw = errorCode(err);
  const code = raw ? { code: raw } : {};
  if (err instanceof UnclearAnswerError || /timed? ?out|timeout/i.test(msg)) {
    return { ...pending(), ...code };
  }
  return { ...failed(msg || 'Payment failed'), ...code };
}
