import type { Transaction } from './walletManager';

/** Words the app or a wallet puts in place of a description, or a raw invoice or zap request. */
const NOT_A_MESSAGE =
  /^(sent|received|payment sent|payment received)$|^⚡ zap (from|to) |^ln(bc|tb)\d|^lnurl1|^\{"|^\[\["/i;

/** What was written with a payment, or nothing if all there is was made up by an app. */
export function activityMessage(tx: Pick<Transaction, 'comment' | 'description' | 'pubkey'>): string {
  for (const text of [tx.comment, tx.pubkey ? undefined : tx.description]) {
    // Kept from a payment's description, which can hold anything.
    const said = typeof text === 'string' ? text.trim() : '';
    if (said && !NOT_A_MESSAGE.test(said)) return said;
  }
  return '';
}

/** "Today, 3:05 PM", "Dec 24, 3:05 PM", and with the year before this one. */
export function activityTime(timestamp: number, now = new Date()): string {
  const date = new Date(timestamp * 1000);
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  const day = date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' })
  });
  return `${day}, ${time}`;
}

export function formatActivityAmount(tx: Pick<Transaction, 'amount' | 'asset'>): string {
  if (!tx.asset) return `${tx.amount.toLocaleString()} sats`;

  const amount = BigInt(tx.asset.amount);
  const divisor = 10n ** BigInt(tx.asset.decimals);
  const whole = amount / divisor;
  const fraction = tx.asset.decimals
    ? `.${(amount % divisor).toString().padStart(tx.asset.decimals, '0').slice(0, 2)}`
    : '';
  const prefix = tx.asset.ticker === 'USDB' ? '$' : '';
  return `${prefix}${whole.toLocaleString()}${fraction} ${tx.asset.ticker}`;
}
