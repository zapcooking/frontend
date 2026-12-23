/**
 * Price assumptions for the eval harness's cost ESTIMATES only. Not used
 * by production code. USD per 1M tokens, OpenAI list prices as recorded
 * at the time of writing — verify against the provider's current price
 * page before quoting any number derived from these.
 */
export const PRICE_PER_MILLION_TOKENS: Record<string, { input: number; output: number }> = {
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  // From OpenAI's gpt-6-luna model page, read 2026-12-13.
  'gpt-6-luna': { input: 0.1, output: 0.5 }
};

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number | undefined {
  const p = PRICE_PER_MILLION_TOKENS[model];
  if (!p) return undefined;
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
}
