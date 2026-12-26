export type PlanPeriod = 'annual' | 'monthly';

/** Longer than any month, shorter than two. */
const ONE_MONTH_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * The plan a membership was bought on, worked out from its length, because Pantry
 * doesn't keep it. Its start is the first one ever, so any second payment looks
 * annual, also after a gap. So do dates we can't read. Checkout shows the price and
 * the period either way.
 */
export function planPeriod(start: string | null | undefined, end: string): PlanPeriod {
  return Date.parse(end) - Date.parse(start ?? '') <= ONE_MONTH_MS ? 'monthly' : 'annual';
}

/** Cook+ checkout, opened on that plan. */
export const renewPath = (period: PlanPeriod) => `/membership/cook-plus-checkout?period=${period}`;
