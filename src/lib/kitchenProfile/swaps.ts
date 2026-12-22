/**
 * "Swaps I always make": up to 10 pairs such as milk → oat milk, typed by the
 * cook in My Kitchen → Preferences. Pure; the same rules check a swap when it
 * is saved, when it is read back, and when the server receives it.
 *
 * This is the only free text in the cooking preferences, so what counts as an
 * ingredient name is narrow: letters, numbers, spaces and a few marks, on one
 * line. Swaps are habits. Nothing here is allergy protection.
 */

import { singularizeToken } from '$lib/pantry/normalization';

export interface UsualSwap {
  /** What recipes ask for ("milk"). */
  from: string;
  /** What the cook uses ("oat milk"). */
  to: string;
}

export const USUAL_SWAPS_MAX = 10;
export const SWAP_NAME_MAX = 40;

const NAME_CHARS = /^[\p{L}\p{M}\p{N} '’&%/-]+$/u;
// A point only inside a number ("1.5% milk"), so a name can't hold two sentences.
// Taken out before the check: older Safari can't load a lookbehind.
const DECIMAL_POINT = /(\d)\.(?=\d)/g;

export type SwapNameProblem = 'empty' | 'long' | 'characters';

export function checkSwapName(raw: unknown): { name: string } | { problem: SwapNameProblem } {
  if (typeof raw !== 'string') return { problem: 'empty' };
  const name = raw.normalize('NFC').trim().replace(/ +/g, ' ');
  if (!name) return { problem: 'empty' };
  if ([...name].length > SWAP_NAME_MAX) return { problem: 'long' };
  if (!NAME_CHARS.test(name.replace(DECIMAL_POINT, '$1')) || !/\p{L}/u.test(name))
    return { problem: 'characters' };
  return { name };
}

/** Singular and plural to one form: peaches/peach, cookies/cookie. Only for comparing, never shown. */
function stem(word: string): string {
  const one = singularizeToken(word);
  if (one.length <= 3) return one;
  return one.replace(/ie$/, 'y').replace(/(ch|sh|x|z)e$/, '$1');
}

/** For comparing names: case, hyphens and a plural ending don't matter; every word does. */
export function ingredientKey(name: string): string {
  return name
    .normalize('NFC')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/-/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(stem)
    .join(' ');
}

/** Valid swaps only, one per ingredient, at most 10. `undefined` when none are left. */
export function sanitizeUsualSwaps(raw: unknown): UsualSwap[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: UsualSwap[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, USUAL_SWAPS_MAX)) {
    const from = checkSwapName(item?.from);
    const to = checkSwapName(item?.to);
    if (!('name' in from) || !('name' in to)) continue;
    const key = ingredientKey(from.name);
    if (seen.has(key) || key === ingredientKey(to.name)) continue;
    seen.add(key);
    out.push({ from: from.name, to: to.name });
  }
  return out.length ? out : undefined;
}

export function sameSwap(a: UsualSwap, b: UsualSwap): boolean {
  return a.from === b.from && a.to === b.to;
}

export function formatSwap(s: UsualSwap): string {
  return `${s.from} → ${s.to}`;
}

const NAME_PROBLEMS: Record<SwapNameProblem, string> = {
  empty: 'Fill in both boxes.',
  long: `Keep each ingredient to ${SWAP_NAME_MAX} characters or fewer.`,
  characters: 'Use only letters, numbers and simple marks such as % or -.'
};

export type SwapEdit = { swaps: UsualSwap[] } | { error: string };

/** The list with one swap added, or with `replacing` changed; else the reason it can't be. */
export function withSwap(
  swaps: readonly UsualSwap[],
  input: { from: string; to: string },
  replacing: UsualSwap | null = null
): SwapEdit {
  const from = checkSwapName(input.from);
  const to = checkSwapName(input.to);
  if ('problem' in from) return { error: NAME_PROBLEMS[from.problem] };
  if ('problem' in to) return { error: NAME_PROBLEMS[to.problem] };
  const at = replacing ? swaps.findIndex((s) => sameSwap(s, replacing)) : -1;
  // Forgotten or changed meanwhile, say in another tab: an edit must not bring it back.
  if (replacing && at < 0)
    return { error: 'That swap was changed or forgotten. Add it again if you still want it.' };
  if (!replacing && swaps.length >= USUAL_SWAPS_MAX) {
    return { error: `You can save up to ${USUAL_SWAPS_MAX} swaps. Forget one to add another.` };
  }
  const key = ingredientKey(from.name);
  if (key === ingredientKey(to.name)) return { error: 'Both boxes have the same ingredient.' };
  const same = swaps.find((s, i) => i !== at && ingredientKey(s.from) === key);
  if (same) return { error: `You already have a swap for ${same.from}.` };
  const next = { from: from.name, to: to.name };
  return { swaps: at < 0 ? [...swaps, next] : swaps.map((s, i) => (i === at ? next : s)) };
}

// ── Cheffy: what the cook's own words set aside ──────────────────

const NOT = "(?:don['’]?t|do not|never)";
const SWAPS = '(?:swap(?:s|ping)?|substitut(?:es?|ions?|ing))';
const NO_SWAPS = new RegExp(
  `\\b(?:(?:no|without|skip|ignore|forget)\\s+(?:(?:any|my|the|usual)\\s+)*|${NOT}\\s+(?:\\w+\\s+){0,3})${SWAPS}\\b`,
  'i'
);
// "Don't forget my swaps" asks for them.
const KEEP_THEM = new RegExp(`\\b${NOT}\\s+(?:forget|ignore|skip)\\b`, 'gi');

/**
 * The swaps a message doesn't set aside. "No swaps" sets aside all of them,
 * "regular milk" only milk. Merely naming the ingredient doesn't.
 */
export function swapsNotSetAside(swaps: readonly UsualSwap[], message: string): UsualSwap[] {
  if (NO_SWAPS.test(message.replace(KEEP_THEM, ''))) return [];
  const text = ` ${ingredientKey(message.replace(/[^\p{L}\p{M}\p{N}\s'’%-]+/gu, ' '))} `;
  return swaps.filter((s) => {
    const from = ingredientKey(s.from);
    return !['regular', 'real', 'normal', 'ordinary'].some((w) => text.includes(` ${w} ${from} `));
  });
}
