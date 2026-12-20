/**
 * The Sous Chef cooking session, worked out on the device from the original
 * recipe and the cooking context. Pure and deterministic: no AI, no network.
 *
 * - Directions keep their order, wording and timing; nothing is rewritten.
 * - Amounts are scaled only where that's reliable (the recipe states one
 *   whole-number yield and the scaled line still parses as the same
 *   ingredient); everything else is labeled as written.
 * - Approved swaps are shown beside the original text. A step that uses a
 *   swapped ingredient is marked for review, because the app can't tell
 *   whether the swap changes its method or timing.
 */

import { recipeSections } from '$lib/recipe/sections';
import { extractRecipeDetails } from '$lib/recipeValidator';
import { parseServings } from '$lib/nourish/servings';
import { parseIngredient } from '$lib/utils/ingredientParser';
import { scaleLineSafely } from '$lib/mealplan/ketoDraft/approval';
import {
  adaptIngredientLine,
  describeSwap,
  swapMentionedIn,
  type IngredientSwap
} from '$lib/mealplan/ketoDraft/adaptations';
import {
  applicableSwaps,
  SERVINGS_SOURCE_LABEL,
  validServings,
  type CookingContext,
  type ServingsSource
} from './context';
import {
  equipmentFor,
  leadTimeSteps,
  prepNotesFor,
  stepTimes,
  type EquipmentItem,
  type LeadTimeStep
} from './prep';

export interface RecipeSource {
  title: string;
  content: string;
}

/**
 * How amounts relate to the servings being cooked.
 * - `scaled`: amounts adjusted from the recipe's yield.
 * - `as-written`: servings match the yield, or none were chosen.
 * - `unknown-yield` / `range-yield`: the recipe doesn't state one fixed yield, so nothing is scaled.
 */
export type ScalingMode = 'scaled' | 'as-written' | 'unknown-yield' | 'range-yield';

/**
 * Per-line amount status.
 * - `scaled`: amount changed to the servings being cooked.
 * - `as-written`: has an amount that is as the recipe wrote it (labeled when the rest are scaled).
 * - `no-amount`: "salt to taste" and the like.
 */
export type AmountStatus = 'scaled' | 'as-written' | 'no-amount';

export interface CookIngredient {
  /** The line as the recipe wrote it. */
  original: string;
  /** What to use: scaled where reliable, with an approved swap applied. */
  display: string;
  amount: AmountStatus;
  swap: IngredientSwap | null;
  /** True when an approved swap leaves this ingredient out. */
  leftOut: boolean;
}

export interface CookStep {
  number: number;
  /** The recipe's own text, unchanged. */
  text: string;
  /** Times mentioned in the step, as written. */
  times: string[];
  /** Approved swaps that this step's text mentions: review before cooking it. */
  swaps: IngredientSwap[];
}

export interface CookSession {
  title: string;
  recipeYield: string | null;
  prepTime: string | null;
  cookTime: string | null;
  servings: number | null;
  scaling: ScalingMode;
  factor: number | null;
  ingredients: CookIngredient[];
  steps: CookStep[];
  equipment: EquipmentItem[];
  leadTime: LeadTimeStep[];
  /** Approved swaps that apply to this recipe. */
  swaps: IngredientSwap[];
  /**
   * True when the context carried swaps but not every one matches this
   * recipe's ingredients, so none were applied: the note can't be tied to
   * this recipe reliably.
   */
  swapsDropped: boolean;
  /** Step numbers that mention a swapped ingredient. */
  stepsToReview: number[];
}

export type CookSessionResult =
  { status: 'ok'; session: CookSession } | { status: 'no-directions'; title: string };

export function scalingFor(
  recipeYield: string | null,
  servings: number | null
): { mode: ScalingMode; factor: number | null } {
  const y = parseServings(recipeYield);
  if (!y.parsed) return { mode: 'unknown-yield', factor: null };
  if (y.lo !== undefined && y.hi !== undefined && y.lo !== y.hi)
    return { mode: 'range-yield', factor: null };
  if (!servings || servings === y.n) return { mode: 'as-written', factor: null };
  return { mode: 'scaled', factor: servings / y.n };
}

export function buildCookSession(
  recipe: RecipeSource,
  ctx: Pick<CookingContext, 'servings' | 'swaps'>
): CookSessionResult {
  const { ingredients: lines, directions } = recipeSections(recipe.content || '');
  const steps = directions.flatMap((phase) => phase.steps);
  const title = recipe.title || 'Recipe';
  if (steps.length === 0) return { status: 'no-directions', title };

  const details = extractRecipeDetails(recipe.content || '');
  const { mode, factor } = scalingFor(details.servings, ctx.servings);
  const fitting = applicableSwaps(ctx.swaps, lines);
  const swapsDropped = fitting.length !== ctx.swaps.length;
  const swaps = swapsDropped ? [] : fitting;

  const ingredients: CookIngredient[] = lines.map((original) => {
    const hasAmount = Boolean(parseIngredient(original).quantity);
    let line = original;
    let amount: AmountStatus = hasAmount ? 'as-written' : 'no-amount';
    if (mode === 'scaled' && factor !== null && hasAmount) {
      const r = scaleLineSafely(original, factor);
      line = r.line;
      if (r.scaled) amount = 'scaled';
    }
    const adapted = adaptIngredientLine(line, swaps);
    return {
      original,
      display: adapted.line,
      amount,
      swap: adapted.swap,
      leftOut: adapted.dropped
    };
  });

  const cookSteps: CookStep[] = steps.map((s, i) => ({
    number: i + 1,
    text: s.text,
    times: stepTimes(s.text),
    swaps: swaps.filter((sw) => swapMentionedIn(sw, s.text))
  }));

  return {
    status: 'ok',
    session: {
      title,
      recipeYield: details.servings,
      prepTime: details.prepTime,
      cookTime: details.cookTime,
      servings: mode === 'scaled' ? ctx.servings : null,
      scaling: mode,
      factor,
      ingredients,
      steps: cookSteps,
      equipment: equipmentFor(cookSteps),
      leadTime: leadTimeSteps(cookSteps),
      swaps,
      swapsDropped,
      stepsToReview: cookSteps.filter((s) => s.swaps.length > 0).map((s) => s.number)
    }
  };
}

/** Ingredient prep notes ("diced", "minced") for the Prep view, using the lines to cook with. */
export function ingredientPrep(session: CookSession): Array<{ line: string; prep: string[] }> {
  return session.ingredients
    .filter((i) => !i.leftOut)
    .map((i) => ({ line: i.display, prep: prepNotesFor(i.display) }))
    .filter((i) => i.prep.length > 0);
}

// ── Servings for the session ──

export interface ServingsView {
  /** Servings being cooked, or null when none is set and the recipe states no single yield. */
  count: number | null;
  source: ServingsSource;
  /** "6 servings · household preference" */
  label: string;
}

/**
 * What the servings control shows. Once the cook changes servings on the
 * page, the source is "selected for this session" until they reset it.
 */
export function servingsView(
  ctx: Pick<CookingContext, 'servings' | 'servingsSource'>,
  session: { servings: number | null; changed: boolean },
  recipeYield: string | null
): ServingsView {
  const source: ServingsSource = session.changed ? 'session' : ctx.servingsSource;
  const y = parseServings(recipeYield);
  const fixed = y.parsed && (y.lo === undefined || y.lo === y.hi) ? y.n : null;
  const count = session.servings ?? (source === 'recipe-yield' ? fixed : null);
  const head =
    count !== null
      ? `${count} ${count === 1 ? 'serving' : 'servings'}`
      : recipeYield?.trim()
        ? `Serves ${recipeYield.trim()}`
        : 'Servings not stated';
  return { count, source, label: `${head} · ${SERVINGS_SOURCE_LABEL[source]}` };
}

/** The next serving count when the cook taps − or +; null start begins at the recipe's lower yield or 1. */
export function adjustServings(
  current: number | null,
  delta: number,
  recipeYield: string | null
): number | null {
  const y = parseServings(recipeYield);
  const start = current ?? (y.parsed ? (y.lo ?? y.n) : null);
  if (start === null) return delta > 0 ? 1 : null;
  return validServings(start + delta) ?? start;
}

/** Step index after moving `delta` steps, kept within the recipe's steps. */
export function stepAfter(index: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(total - 1, Math.max(0, index + delta));
}

// ── Copy (tested) ──

export function scalingMessage(session: CookSession, requested: number | null): string {
  const yieldText = session.recipeYield
    ? `The recipe serves ${session.recipeYield}`
    : 'The recipe doesn’t say how many it serves';
  switch (session.scaling) {
    case 'scaled': {
      const n = session.ingredients.filter((i) => i.amount === 'as-written').length;
      const rest = n
        ? ` ${n} ${n === 1 ? 'amount stays' : 'amounts stay'} as written because ${n === 1 ? 'it' : 'they'} couldn’t be scaled reliably.`
        : '';
      return `${yieldText}. Amounts are scaled to ${session.servings} servings.${rest} Directions and times are as written.`;
    }
    case 'as-written':
      return `${yieldText}. Amounts are as written.`;
    case 'unknown-yield':
      return requested
        ? `${yieldText}, so amounts can’t be scaled to ${requested} and stay as written.`
        : `${yieldText}, so amounts are as written.`;
    case 'range-yield':
      return requested
        ? `${yieldText}, a range, so amounts can’t be scaled to ${requested} and stay as written.`
        : `${yieldText}, a range, so amounts are as written.`;
  }
}

export function swapLabel(s: IngredientSwap): string {
  const text = describeSwap(s);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function stepReviewMessage(swaps: readonly IngredientSwap[]): string {
  const names = swaps.map((s) => s.from).join(' and ');
  return `This step was written for the ${names}. Sous Chef can’t tell whether the swap changes the method or timing, so check this step before you cook it.`;
}

export const SWAP_NOTE_UNMATCHED =
  'Your meal plan has a swap note for this day that Sous Chef couldn’t match reliably to this recipe, so no swaps were carried over. The note is unchanged.';

export const SWAPPED_AMOUNT_NOTE =
  'Amount carried over from the original; not checked for the swap.';
