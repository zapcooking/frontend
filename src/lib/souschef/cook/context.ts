/**
 * Sous Chef cooking context: the small, typed hand-off that both entry
 * points (the recipe page and a planned meal) build, and that the Sous Chef
 * cook page reads. Pure, apart from the sessionStorage helpers at the end.
 *
 * What it carries, and nothing else:
 * - `recipe`: the real recipe coordinate (`30023:<pubkey>:<d>`); the page
 *   loads the original recipe from it, so no recipe text is copied here.
 * - `servings`: what the cook planned or selected, or null for "as written".
 * - `swaps`: substitutions the cook explicitly approved (today only the keto
 *   adaptations approved in the dinner draft). Never inferred here.
 * - `origin`: where it came from, for the page's labels only.
 *
 * It lives in sessionStorage for this tab, under a random id that is the
 * only thing in the URL besides the recipe address, so swaps and serving
 * counts don't end up in history entries, logs or shared links.
 */

import { parseCoordinate, formatCoordinate } from '$lib/coordinate';
import { parseServings } from '$lib/nourish/servings';
import type { MealPlanDay, MealPlanDayKey, MealSlotKey } from '$lib/mealplan/schema';
import {
  isTableSwap,
  matchAdaptationNote,
  swapMentionedIn,
  type IngredientSwap
} from '$lib/mealplan/ketoDraft/adaptations';

export const COOK_CONTEXT_VERSION = 1;
/** Only public recipes; gated recipes (35000) aren't readable here. */
export const COOKABLE_RECIPE_KIND = 30023;

/**
 * Where the serving count came from, as the page labels it:
 * - `session`: selected by the cook for this cook (on the recipe page's
 *   ingredient list, or on the Sous Chef page);
 * - `household`: household servings from cooking preferences;
 * - `recipe-yield`: the recipe's own yield.
 */
export type ServingsSource = 'session' | 'household' | 'recipe-yield';

export const SERVINGS_SOURCE_LABEL: Record<ServingsSource, string> = {
  session: 'selected for this session',
  household: 'household preference',
  'recipe-yield': 'recipe yield'
};

/**
 * How the planned meal's swap note matched:
 * - `none`: no adaptation line for this recipe that day;
 * - `matched`: one line, reliably tied to this recipe; its swaps are carried;
 * - `unreliable`: a line names this recipe but can't be tied to it reliably; nothing carried.
 */
export type SwapNoteMatch = 'none' | 'matched' | 'unreliable';

export type CookOrigin =
  | { kind: 'recipe' }
  | { kind: 'cheffy' }
  | { kind: 'plan'; week: string; day: MealPlanDayKey; slot: MealSlotKey };

export interface CookingContext {
  v: typeof COOK_CONTEXT_VERSION;
  /** Recipe coordinate, `30023:<pubkey>:<d>`. */
  recipe: string;
  /** Servings to cook for, or null to keep the recipe's amounts as written. */
  servings: number | null;
  servingsSource: ServingsSource;
  /** Substitutions the cook explicitly approved. */
  swaps: IngredientSwap[];
  swapNote: SwapNoteMatch;
  origin: CookOrigin;
}

const MAX_SERVINGS = 100;

export function validServings(n: unknown): number | null {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_SERVINGS ? n : null;
}

function cookableCoordinate(a: string): string | null {
  const c = parseCoordinate(a);
  if (!c || Number(c.kind) !== COOKABLE_RECIPE_KIND || !c.identifier) return null;
  return formatCoordinate(c);
}

/**
 * Recipe page → Sous Chef. `scale` is the multiplier the cook picked on the
 * page's ingredient list (½×, 1×, 2×, 3×). It becomes a serving count only
 * when the recipe states a single whole-number yield; otherwise the amounts
 * stay as written.
 */
export function contextFromRecipePage(input: {
  kind: number | undefined;
  pubkey: string;
  identifier: string;
  recipeServings: string | null | undefined;
  scale?: number | null;
}): CookingContext | null {
  if (input.kind !== COOKABLE_RECIPE_KIND || !input.identifier) return null;
  const recipe = cookableCoordinate(`${input.kind}:${input.pubkey}:${input.identifier}`);
  if (!recipe) return null;
  const y = parseServings(input.recipeServings);
  const fixedYield = y.parsed && (y.lo === undefined || y.lo === y.hi) ? y.n : null;
  const scale = typeof input.scale === 'number' && input.scale > 0 ? input.scale : 1;
  const selected = fixedYield && scale !== 1 ? validServings(Math.round(fixedYield * scale)) : null;
  return {
    v: COOK_CONTEXT_VERSION,
    recipe,
    servings: selected ?? fixedYield,
    servingsSource: selected ? 'session' : 'recipe-yield',
    swaps: [],
    swapNote: 'none',
    origin: { kind: 'recipe' }
  };
}

/**
 * A recipe Cheffy found (Find a dinner) → Sous Chef. The request's serving
 * count wins, then saved household servings, then the recipe's own yield.
 */
export function contextFromSuggestion(input: {
  a: string;
  recipeServings: string | null | undefined;
  servings: { value: number; from: 'request' | 'saved' } | null;
}): CookingContext | null {
  const recipe = cookableCoordinate(input.a);
  if (!recipe) return null;
  const chosen = validServings(input.servings?.value);
  const y = parseServings(input.recipeServings);
  const fixedYield = y.parsed && (y.lo === undefined || y.lo === y.hi) ? y.n : null;
  return {
    v: COOK_CONTEXT_VERSION,
    recipe,
    servings: chosen ?? fixedYield,
    servingsSource: !chosen
      ? 'recipe-yield'
      : input.servings?.from === 'request'
        ? 'session'
        : 'household',
    swaps: [],
    swapNote: 'none',
    origin: { kind: 'cheffy' }
  };
}

/**
 * Planned meal → Sous Chef. Reads the slot as it is now: the recipe in it,
 * the planned servings (household servings from cooking preferences, when
 * the cook set them), and the swaps approved for this recipe in the day's
 * notes. Null for an empty slot, a text entry or a recipe Sous Chef can't open.
 *
 * Swaps are carried only when the note is reliably this recipe's: the keto
 * draft writes the slot's title and the note line from the same value, so
 * the line must name the slot's stored title, be the only such line, and no
 * other recipe slot that day may share the title. The page also drops them
 * unless every swap matches one of the loaded recipe's ingredients.
 */
export function contextFromPlannedSlot(input: {
  week: string;
  day: MealPlanDayKey;
  slot: MealSlotKey;
  planDay: MealPlanDay | undefined;
  plannedServings?: number | null;
}): CookingContext | null {
  const entry = input.planDay?.slots?.[input.slot];
  if (!entry || entry.type !== 'recipe') return null;
  const recipe = cookableCoordinate(entry.a);
  if (!recipe) return null;
  const title = typeof entry.title === 'string' ? entry.title.trim() : '';
  const match = matchAdaptationNote(input.planDay?.notes, title);
  let swapNote: SwapNoteMatch = match.status;
  let swaps: IngredientSwap[] = match.status === 'matched' ? match.adaptation.swaps : [];
  if (match.status === 'matched') {
    const sharesTitle = Object.entries(input.planDay?.slots ?? {}).some(
      ([key, other]) =>
        key !== input.slot &&
        other?.type === 'recipe' &&
        other.a !== entry.a &&
        typeof other.title === 'string' &&
        other.title.trim() === title
    );
    if (sharesTitle) {
      swapNote = 'unreliable';
      swaps = [];
    }
  }
  const planned = validServings(input.plannedServings ?? null);
  return {
    v: COOK_CONTEXT_VERSION,
    recipe,
    servings: planned,
    servingsSource: planned ? 'household' : 'recipe-yield',
    swaps,
    swapNote,
    origin: { kind: 'plan', week: input.week, day: input.day, slot: input.slot }
  };
}

/** Swaps that apply to this recipe's ingredients; others are dropped as not applicable. */
export function applicableSwaps(
  swaps: readonly IngredientSwap[],
  ingredients: readonly string[]
): IngredientSwap[] {
  return swaps.filter((s) => ingredients.some((line) => swapMentionedIn(s, line)));
}

// ── Validation of a stored context (defensive: storage is user-editable) ──

const DAY_RE = /^(mon|tue|wed|thu|fri|sat|sun)$/;
const SLOT_RE = /^(breakfast|lunch|dinner|snack)$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseCookingContext(raw: unknown): CookingContext | null {
  if (!isRecord(raw) || raw.v !== COOK_CONTEXT_VERSION || typeof raw.recipe !== 'string')
    return null;
  const recipe = cookableCoordinate(raw.recipe);
  if (!recipe) return null;
  const servings = raw.servings === null ? null : validServings(raw.servings);
  if (raw.servings !== null && servings === null) return null;
  const source = raw.servingsSource;
  if (source !== 'session' && source !== 'household' && source !== 'recipe-yield') return null;
  const swapNote = raw.swapNote;
  if (swapNote !== 'none' && swapNote !== 'matched' && swapNote !== 'unreliable') return null;
  if (!Array.isArray(raw.swaps)) return null;
  const swaps: IngredientSwap[] = [];
  for (const s of raw.swaps) {
    if (!isRecord(s) || typeof s.from !== 'string' || !(s.to === null || typeof s.to === 'string'))
      return null;
    const swap = { from: s.from, to: s.to as string | null };
    // Only swaps the adaptation table makes: anything else wasn't approved through the app.
    if (!isTableSwap(swap)) return null;
    swaps.push(swap);
  }
  const o = raw.origin;
  let origin: CookOrigin;
  if (isRecord(o) && o.kind === 'recipe') origin = { kind: 'recipe' };
  else if (isRecord(o) && o.kind === 'cheffy') origin = { kind: 'cheffy' };
  else if (
    isRecord(o) &&
    o.kind === 'plan' &&
    typeof o.week === 'string' &&
    typeof o.day === 'string' &&
    DAY_RE.test(o.day) &&
    typeof o.slot === 'string' &&
    SLOT_RE.test(o.slot)
  ) {
    origin = {
      kind: 'plan',
      week: o.week,
      day: o.day as MealPlanDayKey,
      slot: o.slot as MealSlotKey
    };
  } else return null;
  if (swapNote !== 'matched' && swaps.length) return null;
  return {
    v: COOK_CONTEXT_VERSION,
    recipe,
    servings,
    servingsSource: source,
    swaps,
    swapNote,
    origin
  };
}

// ── Session storage (this tab only) ──

export const COOK_CONTEXT_PREFIX = 'zc.sousChef.cook.v1:';
const ID_RE = /^[a-z0-9]{8,32}$/;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function newCookSessionId(rand: () => number = Math.random): string {
  let id = '';
  while (id.length < 16) id += Math.floor(rand() * 36).toString(36);
  return id;
}

export function saveCookingContext(
  storage: KeyValueStorage,
  id: string,
  ctx: CookingContext
): boolean {
  if (!ID_RE.test(id)) return false;
  try {
    storage.setItem(COOK_CONTEXT_PREFIX + id, JSON.stringify(ctx));
    return true;
  } catch {
    return false;
  }
}

export function readCookingContext(
  storage: KeyValueStorage,
  id: string | null
): CookingContext | null {
  if (!id || !ID_RE.test(id)) return null;
  try {
    const raw = storage.getItem(COOK_CONTEXT_PREFIX + id);
    return raw ? parseCookingContext(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/** The Sous Chef cook page for a context saved under `id`. */
export function cookHref(ctx: CookingContext, id: string): string {
  const params = new URLSearchParams({ recipe: ctx.recipe, s: id });
  return `/souschef/cook?${params.toString()}`;
}
