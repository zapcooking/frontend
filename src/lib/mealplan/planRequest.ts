/**
 * Assembles the "Plan with Cheffy" request (POST /api/zappy/meal-plan)
 * from form state, so the pantry rules below are unit-tested rather than
 * living only in CheffyPlanModal.
 *
 * Two different pantry paths:
 *
 * - **Use My Pantry (manual, per plan).** The cook turned the chip on for
 *   this plan. As before: candidates carry their pantry match, the request
 *   sets `prioritizePantry`, and `pantryIngredients` sends pantry names to
 *   the AI provider. The form says so next to the chip.
 * - **Saved "pantry first" preference (cooking preferences beta).** Ranking
 *   only, on this device: pantry matches decide which candidates make the
 *   capped list and in what order. Nothing pantry-derived is sent: no
 *   `pantryIngredients`, no `prioritizePantry`, no `usePantry` mode, and
 *   each candidate's `pantry` match (which names what the cook has) is
 *   stripped before the request leaves the device.
 */

import type { PantryItem } from '$lib/pantry/schema';
import { matchRecipeToPantry } from '$lib/pantry/matching';
import {
  MAX_PANTRY_INGREDIENTS,
  filterRecipeCandidates,
  hasEnabledPlanningMode,
  type FilterCandidatesOptions,
  type MealPlanGenerationRequest,
  type PlanningPreferences,
  type RecipeCandidate
} from './generation';

export type PlanPantryMode = 'send' | 'local-rank' | 'off';

/**
 * `send` when the cook chose Use My Pantry for this plan; `local-rank` when
 * only the saved preference asks for it (and there is a pantry to rank
 * with); otherwise `off`.
 */
export function planPantryMode(opts: {
  manualUsePantry: boolean;
  savedPantryFirst: boolean;
  pantryCount: number;
}): PlanPantryMode {
  if (opts.manualUsePantry) return 'send';
  if (opts.savedPantryFirst && opts.pantryCount > 0) return 'local-rank';
  return 'off';
}

export function withPantryMatch(
  candidate: RecipeCandidate,
  pantry: Array<Pick<PantryItem, 'name' | 'normalizedName'>>
): RecipeCandidate {
  const match = matchRecipeToPantry(candidate.ingredients, pantry);
  return {
    ...candidate,
    pantry: {
      matchedCount: match.matchedCount,
      totalCount: match.totalIngredients,
      matchRatio: match.matchRatio,
      matchedIngredients: match.matchedIngredients,
      missingIngredients: match.missingIngredients
    }
  };
}

function withoutPantry(candidate: RecipeCandidate): RecipeCandidate {
  const { pantry: _pantry, ...rest } = candidate;
  return rest;
}

export interface AssemblePlanRequestInput {
  /** Everything except candidates and the pantry/mode fields this function owns. */
  base: Omit<
    MealPlanGenerationRequest,
    'candidates' | 'prioritizePantry' | 'pantryIngredients' | 'planningPreferences'
  >;
  /** Wire candidates without pantry matches (Nourish may already be attached). */
  candidates: RecipeCandidate[];
  /** The plan's chips. `usePantry` is the manual Use My Pantry choice. */
  planningPreferences: PlanningPreferences;
  /** Hard filters for `filterRecipeCandidates`; pantry/mode options are set here. */
  filter: Omit<FilterCandidatesOptions, 'prioritizePantry' | 'planningPreferences'>;
  /** Saved cooking preference (beta), already gated by the flag. */
  savedPantryFirst: boolean;
  pantryItems: Array<Pick<PantryItem, 'name' | 'normalizedName'>>;
}

/** `null` when no candidate survives the filters (the modal's existing "no recipes" path). */
export function assemblePlanRequest(input: AssemblePlanRequestInput): MealPlanGenerationRequest | null {
  const mode = planPantryMode({
    manualUsePantry: input.planningPreferences.usePantry,
    savedPantryFirst: input.savedPantryFirst,
    pantryCount: input.pantryItems.length
  });

  const ranked = filterRecipeCandidates(
    mode === 'off' || input.pantryItems.length === 0
      ? input.candidates
      : input.candidates.map((c) => withPantryMatch(c, input.pantryItems)),
    {
      ...input.filter,
      // Local ranking for both pantry paths; only `send` tells the server.
      prioritizePantry: mode !== 'off',
      planningPreferences: input.planningPreferences
    }
  );
  if (ranked.length === 0) return null;

  const send = mode === 'send';
  return {
    ...input.base,
    planningPreferences: hasEnabledPlanningMode(input.planningPreferences)
      ? input.planningPreferences
      : undefined,
    prioritizePantry: send || undefined,
    pantryIngredients: send
      ? input.pantryItems.map((item) => item.name).slice(0, MAX_PANTRY_INGREDIENTS)
      : undefined,
    candidates: send ? ranked : ranked.map(withoutPantry)
  };
}
