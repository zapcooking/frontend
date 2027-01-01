export interface SparkPaymentAsset {
  ticker: string;
  amount: string;
  decimals: number;
}

function conversionSides(payment: any): any[] {
  const conversions = payment.conversionDetails?.conversions || payment.conversion_details?.conversions || [];
  return conversions.flatMap((conversion: any) => [conversion.from, conversion.to].filter(Boolean));
}

/**
 * True when the conversion's destination is bitcoin — the payment ended as
 * sats, so the row is sats-denominated and the token side of the conversion
 * is what was *spent*, not what arrived. Rendering both legs of a USD-mode
 * round-trip in the token makes them read as two identical "$12.61 USDB"
 * credits with the sats leg's outcome invisible.
 */
export function conversionDestinedForBitcoin(payment: any): boolean {
  const conversions = payment.conversionDetails?.conversions || payment.conversion_details?.conversions || [];
  if (conversions.length === 0) return false;
  return conversions.every((conversion: any) => {
    const ticker = conversion?.to?.asset?.ticker;
    return ticker === 'BTC' || ticker === 'Bitcoin';
  });
}

/**
 * Spark keeps the original Lightning method for stable-balance receives. The
 * token amount is instead recorded on the token side of conversionDetails.
 */
export function extractSparkPaymentAsset(payment: any): SparkPaymentAsset | undefined {
  const amount = String(payment.amount ?? 0);
  const directMetadata = payment.details?.type === 'token' ? payment.details.metadata : undefined;
  if (directMetadata) {
    return {
      ticker: directMetadata.ticker || directMetadata.name || 'Token',
      amount,
      decimals: Number(directMetadata.decimals ?? 0)
    };
  }

  const tokenSide = conversionSides(payment).find((side: any) => side?.asset?.identifier);
  if (!tokenSide) return undefined;

  return {
    ticker: tokenSide.asset.ticker || 'Token',
    amount: String(tokenSide.amount ?? 0),
    decimals: Number(tokenSide.asset.decimals ?? 0)
  };
}

/**
 * Transaction.amount is always sats. Token payment payloads may put token
 * base units in payment.amount, so derive their sat value from the BTC leg.
 */
export function extractSparkPaymentSats(payment: any, hasTokenAsset: boolean): number {
  const explicitSats = payment.amountSat ?? payment.amount_sat;
  if (explicitSats !== undefined && explicitSats !== null) return Number(explicitSats);

  const amountMsat = payment.amountMsat ?? payment.amount_msat ?? payment.amountMSat;
  if (amountMsat !== undefined && amountMsat !== null) return Math.floor(Number(amountMsat) / 1000);

  if (hasTokenAsset) {
    const bitcoinSide = conversionSides(payment).find(
      (side: any) => side?.asset?.ticker === 'BTC' || side?.asset?.ticker === 'Bitcoin'
    );
    return Number(bitcoinSide?.amount ?? 0);
  }

  return Number(payment.amount ?? 0);
}

export type SparkConversionStatus = 'pending' | 'completed' | 'failed' | 'refundNeeded' | 'refunded';

/** Bitcoin that became dollars on the way, or the other way around. */
export interface SparkConversion {
  /** Within the wallet: nobody else paid or was paid. */
  own: boolean;
  /** Spark sends back what it couldn't convert by itself: `refundNeeded` until it has. */
  status: SparkConversionStatus;
  /** Bitcoin's amount is in sats, with ticker BTC. */
  from?: SparkPaymentAsset;
  to?: SparkPaymentAsset;
  /** What it cost, each in what it was taken from. */
  fees: SparkPaymentAsset[];
}

const isBitcoin = (asset: any) => asset?.ticker === 'BTC' || asset?.ticker === 'Bitcoin';
export const isTokenPayment = (payment: any) =>
  payment.details?.type === 'token' || payment.method === 'token';

function sideAsset(side: any, amount: unknown): SparkPaymentAsset | undefined {
  if (!side?.asset) return undefined;
  return isBitcoin(side.asset)
    ? { ticker: 'BTC', amount: String(amount ?? 0), decimals: 0 }
    : {
        ticker: side.asset.ticker || 'Token',
        amount: String(amount ?? 0),
        decimals: Number(side.asset.decimals ?? 0)
      };
}

export function extractSparkConversion(payment: any, incoming: boolean): SparkConversion | undefined {
  const all = payment.conversionDetails ?? payment.conversion_details;
  const steps: any[] = all?.conversions ?? [];
  // A part of a conversion that is listed by itself says so in its details.
  const said = payment.details?.conversionInfo;
  const info = said && (said.type ?? 'amm') === 'amm' ? said : undefined; // the others pay someone on another chain
  if (!all && !info) return undefined;

  const first = steps[0]?.from;
  const last = steps[steps.length - 1]?.to;
  const token = isTokenPayment(payment);
  // Lightning and on-chain payments are always with someone else. For the rest: what
  // comes out of a conversion is their own, and so is what goes into one. A payment is
  // the other way around: it comes in and is converted, or is converted and goes out.
  const inside = !['lightning', 'deposit', 'withdraw'].includes(payment.details?.type ?? payment.method);
  const end = incoming ? last : first;
  const own =
    info?.purpose?.type === 'selfTransfer' ||
    (end ? isBitcoin(end.asset) !== token : !!info) ||
    (incoming && conversionDestinedForBitcoin(payment));

  return {
    own: inside && own,
    status: all?.status ?? info?.status ?? 'completed',
    from: sideAsset(first, first?.amount),
    to: sideAsset(last, last?.amount),
    fees: steps
      .flatMap((step) => [step?.from, step?.to])
      .filter((side) => Number(side?.fee ?? 0) > 0)
      .map((side) => sideAsset(side, side.fee))
      .filter((fee): fee is SparkPaymentAsset => !!fee)
  };
}
