/**
 * Gate on model output before anything is scored or published.
 *
 * A Nourish result is only real if all eight core health dimensions came
 * back with a usable score. Without this, `{}` or an unrelated object
 * would clamp every missing score to 0, compute an all-zero overall, and
 * be published as if it were an analysis.
 *
 * A score of 0 is valid and kept. Optional fields (kidFriendly, summary,
 * improvements, ingredients, macros) stay optional and keep their
 * existing defensive parsing.
 */

export const CORE_NOURISH_DIMENSIONS = [
  'gut',
  'protein',
  'realFood',
  'antiInflammatory',
  'bloodSugar',
  'immuneSupportive',
  'brainHealth',
  'heartHealth'
] as const;

/** A finite number in 0–10 (the prompt asks for integers; clampScore rounds). */
export function isValidDimensionScore(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10;
}

export function hasValidCoreScores(parsed: unknown): parsed is Record<string, { score: number }> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const sheet = parsed as Record<string, unknown>;
  return CORE_NOURISH_DIMENSIONS.every((dim) => {
    const entry = sheet[dim];
    return (
      !!entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      isValidDimensionScore((entry as { score?: unknown }).score)
    );
  });
}
