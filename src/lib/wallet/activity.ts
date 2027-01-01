import type { SparkConversion, SparkPaymentAsset } from './sparkPayment';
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
  return tx.asset ? formatAsset(tx.asset) : `${tx.amount.toLocaleString()} sats`;
}

/** "$1.89 USDB", or "1,890 sats" for bitcoin. */
export function formatAsset(asset: SparkPaymentAsset): string {
  const amount = BigInt(asset.amount);
  if (asset.ticker === 'BTC') return `${amount.toLocaleString()} sats`;
  const divisor = 10n ** BigInt(asset.decimals);
  const dollar = asset.ticker === 'USDB' ? '$' : '';
  if (dollar && amount > 0n && amount * 100n < divisor) return `under $0.01 ${asset.ticker}`;
  const fraction = asset.decimals
    ? `.${(amount % divisor).toString().padStart(asset.decimals, '0').slice(0, 2)}`
    : '';
  return `${dollar}${(amount / divisor).toLocaleString()}${fraction} ${asset.ticker}`;
}

const nameOf = (asset: SparkPaymentAsset) => (asset.ticker === 'BTC' ? 'Bitcoin' : asset.ticker);

/** "Bitcoin to USDB", for a conversion within the wallet. */
export function swapTitle(conversion: SparkConversion): string {
  const { from, to } = conversion;
  return from && to ? `${nameOf(from)} to ${nameOf(to)}` : 'Converted';
}

/** The other side of a conversion that went through: what it was before, or what paid for it. */
export function conversionNote(tx: Transaction, amountsVisible = true): string {
  const conversion = tx.conversion;
  if (!conversion?.from || conversion.status !== 'completed' || tx.status === 'failed') return '';
  if (conversion.own && !amountsVisible) return ''; // the title says it
  const before = amountsVisible ? formatAsset(conversion.from) : nameOf(conversion.from);
  if (conversion.own) return `From ${before}`;
  return tx.type === 'incoming' ? `Converted from ${before}` : `Paid with ${before}`;
}

/** Where a payment stands, when it isn't simply done. */
export function activityStatus(tx: Transaction): { text: string; bad?: boolean; waiting?: boolean } | null {
  const { conversion } = tx;
  const received = !!conversion && !conversion.own && tx.type === 'incoming';
  if (conversion?.status === 'refundNeeded') {
    return { text: received ? 'Conversion failed, refund pending' : 'Failed, refund pending', bad: true };
  }
  if (conversion?.status === 'refunded') {
    return { text: received ? 'Not converted, refunded to this wallet' : 'Failed, refunded', bad: true };
  }
  if (tx.status === 'failed') return { text: 'Failed', bad: true };
  if (conversion?.status === 'failed') {
    return { text: conversion.own || received ? 'Conversion failed' : 'Failed', bad: true };
  }
  if (conversion?.status === 'pending' && (conversion.own || (received && tx.status !== 'pending'))) {
    return { text: `Converting${conversion.to ? ` to ${nameOf(conversion.to)}` : ''}...`, waiting: true };
  }
  if (tx.status === 'pending' || conversion?.status === 'pending') {
    return { text: tx.type === 'incoming' ? 'Receiving payment...' : 'Sending payment...', waiting: true };
  }
  return null;
}
