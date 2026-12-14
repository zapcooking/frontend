/**
 * Keto adaptations: common ingredient swaps, worked out on the device
 * from a fixed table (no AI). Pure.
 *
 * An adaptation is a different dish from the recipe as published, so:
 * - it is always labeled as an adaptation, never as a match;
 * - the original recipe's Nourish carb estimate is NOT carried over (it
 *   describes the unswapped recipe), and no estimate is made for the
 *   swapped version;
 * - with a strict carb limit it can't count as a match, because nothing
 *   has estimated it.
 */

export interface IngredientSwap {
  /** What's swapped out, as shown ("rice"). */
  from: string;
  /** What goes in; null means "leave it out". */
  to: string | null;
}

export interface KetoAdaptation {
  swaps: IngredientSwap[];
}

interface SwapRule extends IngredientSwap {
  match: RegExp;
  unless?: RegExp;
}

const RULES: readonly SwapRule[] = [
  {
    from: 'rice',
    to: 'cauliflower rice',
    match: /\b(?:(?:white|brown|jasmine|basmati|arborio|long[- ]grain|cooked)\s+)?rice\b/i,
    unless: /\bcauliflower rice\b|\brice (?:vinegar|wine|paper|flour)\b|\bmirin\b/i
  },
  {
    from: 'pasta',
    to: 'zucchini noodles',
    match:
      /\b(?:spaghetti|linguine|fettuccine|penne|rigatoni|fusilli|orzo|macaroni|pasta|egg noodles|ramen noodles|udon|noodles)\b/i,
    unless: /\b(?:zucchini|shirataki|konjac|kelp)\b/i
  },
  {
    from: 'potatoes',
    to: 'cauliflower',
    match: /\b(?:sweet )?potato(?:es)?\b/i,
    unless: /\bpotato starch\b/i
  },
  {
    from: 'tortillas',
    to: 'lettuce wraps',
    match: /\btortillas?\b|\btaco shells?\b/i,
    unless: /\blow[- ]carb\b/i
  },
  {
    from: 'breadcrumbs',
    to: 'crushed pork rinds',
    match: /\b(?:bread ?crumbs|panko)\b/i
  },
  {
    from: 'bread',
    to: 'lettuce leaves',
    match: /\b(?:burger buns?|buns?|bread|baguette|pita|naan|rolls?)\b/i,
    unless: /\b(?:bread ?crumbs|egg rolls?|spring rolls?|low[- ]carb)\b/i
  },
  {
    from: 'flour',
    to: 'almond flour',
    match: /\b(?:all[- ]purpose |plain |wheat |self[- ]raising )?flour\b/i,
    unless: /\b(?:almond|coconut|rice) flour\b/i
  },
  {
    from: 'sugar',
    to: null,
    match: /\b(?:brown sugar|white sugar|sugar|honey|maple syrup|agave)\b/i,
    unless: /\bsugar[- ]free\b/i
  }
];

function ruleFor(line: string): SwapRule | null {
  for (const rule of RULES) {
    if (rule.match.test(line) && !(rule.unless && rule.unless.test(line))) return rule;
  }
  return null;
}

/** The swaps for a recipe's ingredients, or null when none apply. Each swap once. */
export function ketoAdaptation(ingredients: readonly string[] | undefined): KetoAdaptation | null {
  const seen = new Set<string>();
  const swaps: IngredientSwap[] = [];
  for (const line of ingredients ?? []) {
    const rule = ruleFor(line || '');
    if (!rule || seen.has(rule.from)) continue;
    seen.add(rule.from);
    swaps.push({ from: rule.from, to: rule.to });
  }
  return swaps.length ? { swaps } : null;
}

export function describeSwap(s: IngredientSwap): string {
  return s.to ? `swap the ${s.from} for ${s.to}` : `leave out the ${s.from}`;
}

/** "Adaptation: swap the rice for cauliflower rice and leave out the sugar." */
export function adaptationSummary(a: KetoAdaptation): string {
  const parts = a.swaps.map(describeSwap);
  const joined =
    parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `Adaptation: ${joined}.`;
}

/** What the draft says about every adaptation: no carb figure, on purpose. */
export const ADAPTATION_CARB_NOTE =
  'Not a match: the original recipe’s carb estimate doesn’t apply to this version, and the adapted version hasn’t been estimated.';

/**
 * Ingredient lines for groceries, with the swaps applied: a swapped line
 * keeps its quantity with the replacement ingredient; a "leave it out"
 * line is dropped. Lines without a swap are unchanged.
 */
export function adaptIngredientLines(lines: readonly string[], a: KetoAdaptation): string[] {
  const active = new Set(a.swaps.map((s) => s.from));
  const out: string[] = [];
  for (const line of lines) {
    const rule = ruleFor(line || '');
    if (!rule || !active.has(rule.from)) {
      out.push(line);
      continue;
    }
    if (!rule.to) continue;
    out.push(line.replace(rule.match, rule.to));
  }
  return out;
}

/** Day-note line written with an approved adaptation (the meal-plan schema has no slot field for it). */
export function adaptationDayNote(title: string, a: KetoAdaptation): string {
  return `Keto adaptation for ${title}: ${a.swaps.map(describeSwap).join('; ')}. Carbs not estimated for this version.`;
}
