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

/** The table rule for a swap, or null when the pair isn't one this module makes. */
function ruleForSwap(s: IngredientSwap): SwapRule | null {
  return RULES.find((r) => r.from === s.from && r.to === s.to) ?? null;
}

/** Is this one of the table's swaps (the only ones the app can have approved)? */
export function isTableSwap(s: IngredientSwap): boolean {
  return ruleForSwap(s) !== null;
}

/** Does this text (an ingredient line or a step) mention the swapped-out ingredient? */
export function swapMentionedIn(s: IngredientSwap, text: string): boolean {
  const rule = ruleForSwap(s);
  if (!rule || !text) return false;
  return rule.match.test(text) && !(rule.unless && rule.unless.test(text));
}

/**
 * One ingredient line with the approved swaps applied, the same way as
 * `adaptIngredientLines`: the first matching table rule decides, a swapped
 * line keeps its amount, a "leave it out" line is dropped.
 */
export function adaptIngredientLine(
  line: string,
  swaps: readonly IngredientSwap[]
): { line: string; swap: IngredientSwap | null; dropped: boolean } {
  const rule = ruleFor(line || '');
  const swap = rule ? (swaps.find((s) => s.from === rule.from && s.to === rule.to) ?? null) : null;
  if (!rule || !swap) return { line, swap: null, dropped: false };
  if (!rule.to) return { line, swap, dropped: true };
  return { line: line.replace(rule.match, rule.to), swap, dropped: false };
}

const DAY_NOTE_LINE =
  /^Keto adaptation for (.+): ((?:swap the|leave out the) .+)\. Carbs not estimated for this version\.$/;

function parseSwapPhrase(phrase: string): IngredientSwap | null {
  const swapMatch = phrase.match(/^swap the (.+) for (.+)$/);
  const candidate: IngredientSwap | null = swapMatch
    ? { from: swapMatch[1], to: swapMatch[2] }
    : phrase.startsWith('leave out the ')
      ? { from: phrase.slice('leave out the '.length), to: null }
      : null;
  return candidate && ruleForSwap(candidate) ? candidate : null;
}

export type AdaptationNoteMatch =
  | { status: 'none' }
  | { status: 'matched'; adaptation: KetoAdaptation }
  /** A line names this title but can't be trusted: two different lines, or swaps not from the table. */
  | { status: 'unreliable' };

/**
 * The swaps the cook approved for `title`, read back from the day note that
 * `adaptationDayNote` wrote (the meal-plan schema has no slot field for
 * them). Only exact lines for this title count, and only when there is one
 * such line (repeats of the same line are fine) whose swaps all come from
 * the table above. Anything else in the notes is ignored.
 */
export function matchAdaptationNote(
  notes: string | undefined,
  title: string | undefined
): AdaptationNoteMatch {
  const wanted = (title || '').trim();
  if (!notes || !wanted) return { status: 'none' };
  const lines = new Set<string>();
  for (const raw of notes.split('\n')) {
    const m = raw.trim().match(DAY_NOTE_LINE);
    if (m && m[1] === wanted) lines.add(m[2]);
  }
  if (lines.size === 0) return { status: 'none' };
  if (lines.size > 1) return { status: 'unreliable' };
  const swaps = [...lines][0].split('; ').map(parseSwapPhrase);
  if (!swaps.length || !swaps.every((s): s is IngredientSwap => s !== null))
    return { status: 'unreliable' };
  return { status: 'matched', adaptation: { swaps } };
}

/** The approved adaptation for `title` when the day note matches it reliably, else null. */
export function approvedAdaptationFromDayNotes(
  notes: string | undefined,
  title: string | undefined
): KetoAdaptation | null {
  const m = matchAdaptationNote(notes, title);
  return m.status === 'matched' ? m.adaptation : null;
}
