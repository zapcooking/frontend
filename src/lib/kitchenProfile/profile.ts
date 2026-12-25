/**
 * Cooking preferences ("kitchen profile"), Phase 1 beta.
 *
 * One small, structured profile that Cheffy, the Meal Planner and Nourish
 * read. Pure logic with no Svelte or DOM imports, so every rule is
 * unit-tested; `$lib/stores/kitchenProfile` wires it to the signed-in account.
 *
 * Where it lives: this device only, in localStorage under a key that
 * includes the account's hex pubkey. No relay sync, no server copy. Every
 * field is optional; an empty profile is stored as no profile at all.
 *
 * Organic memory (beta): next to the profile, each saved field keeps a
 * small structured note of how it was learned (`KitchenProfileMeta`): the
 * source and the day. Never message text. The profile is still the only
 * thing any feature reads or sends; the note is for "What Cheffy remembers".
 */

import { formatSwap, sanitizeUsualSwaps, type UsualSwap } from './swaps';

export const KITCHEN_PROFILE_SCHEMA_VERSION = 1;

/** Same bounds as the planner's `MealPlanPreferences.servings` parser. */
export const HOUSEHOLD_SERVINGS_MIN = 1;
export const HOUSEHOLD_SERVINGS_MAX = 24;
export const WEEKNIGHT_MINUTES_MIN = 5;
export const WEEKNIGHT_MINUTES_MAX = 240;
/** Strict total-carb limit, grams per serving. Total carbs only: no net carbs. */
export const CARB_LIMIT_MIN = 5;
export const CARB_LIMIT_MAX = 100;

/** The only dietary goal the beta knows. Saved only when the cook explicitly asks. */
export const DIETARY_GOAL_IDS = ['keto'] as const;
export type DietaryGoalId = (typeof DIETARY_GOAL_IDS)[number];

export interface DietaryGoal {
  id: DietaryGoalId;
  /** Optional strict limit on Nourish's estimated total carbs per serving, in grams. */
  maxCarbsPerServing?: number;
  /**
   * `true`: "at most N g" (≤ N). Absent: "under N g" (< N). Kept only with
   * a limit; older entries without it read as "under", as they always did.
   */
  carbLimitAtMost?: true;
}

/** A total-carb limit as the cook said it: "under 20 g" is < 20, "at most 20 g" is ≤ 20. */
export interface CarbLimitPhrase {
  grams: number;
  atMost: boolean;
}

const CARB_LIMIT_PHRASE =
  /(?:\b(under|below|less than|fewer than|no more than|not more than|at most|max(?:imum)?|up to)\s+|(<=|≤|<)\s*)(\d{1,3})\s*(?:g|grams?)\b[^.!?\n]{0,20}?\bcarbs?\b|\b(\d{1,3})\s*(?:g|grams?)\s+(?:of\s+)?(?:total\s+)?carbs?\b/i;
const STRICT_WORDS = new Set(['under', 'below', 'less than', 'fewer than', '<']);

/**
 * The first total-carb limit in `text`, with its operator. A bare
 * "20g carbs" names a cap without "under", so it reads as "at most".
 * Net carbs are the caller's concern (not a total-carb limit).
 */
export function parseCarbLimitPhrase(text: string): CarbLimitPhrase | undefined {
  const m = String(text || '').match(CARB_LIMIT_PHRASE);
  if (!m) return undefined;
  const grams = sanitizeCarbLimit(Number(m[3] ?? m[4]));
  if (grams === undefined) return undefined;
  const op = (m[1] ?? m[2] ?? '').toLowerCase();
  return { grams, atMost: !STRICT_WORDS.has(op) };
}

/** Is `grams` within the limit? "under" is <, "at most" is ≤. */
export function withinCarbLimit(grams: number, limit: CarbLimitPhrase): boolean {
  return limit.atMost ? grams <= limit.grams : grams < limit.grams;
}

/** "under 20 g" / "at most 20 g". */
export function carbLimitWords(limit: CarbLimitPhrase): string {
  return `${limit.atMost ? 'at most' : 'under'} ${limit.grams} g`;
}

export const KITCHEN_PROFILE_FIELDS = [
  'householdServings',
  'weeknightMaxMinutes',
  'pantryFirst',
  'dietaryGoal',
  'swaps'
] as const;
export type KitchenProfileField = (typeof KITCHEN_PROFILE_FIELDS)[number];

export interface KitchenProfile {
  /** How many people the cook usually cooks for. */
  householdServings?: number;
  /** Longest total time the cook wants for a weeknight dinner, in minutes. */
  weeknightMaxMinutes?: number;
  /** Prefer recipes that use what is already in the pantry. Only `true` is stored. */
  pantryFirst?: true;
  /**
   * A dietary goal (keto-friendly), saved only on the cook's explicit
   * request. Closer to health data than the other fields: Cheffy sends it
   * only behind its own opt-in, and the planner asks before sending it.
   */
  dietaryGoal?: DietaryGoal;
  /**
   * "Swaps I always make", typed by hand in Preferences (never learned from
   * chat). The only free text here; see `swaps.ts` for what is accepted.
   */
  swaps?: UsualSwap[];
}

export const KITCHEN_PROFILE_LABELS: Record<KitchenProfileField, string> = {
  householdServings: 'Household servings',
  weeknightMaxMinutes: 'Weeknight dinners',
  pantryFirst: 'Pantry first',
  dietaryGoal: 'Dietary goal',
  swaps: 'Swaps I always make'
};

export function emptyKitchenProfile(): KitchenProfile {
  return {};
}

function intInRange(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.round(v);
  return n >= min && n <= max ? n : undefined;
}

export function sanitizeHouseholdServings(v: unknown): number | undefined {
  return intInRange(v, HOUSEHOLD_SERVINGS_MIN, HOUSEHOLD_SERVINGS_MAX);
}

export function sanitizeWeeknightMinutes(v: unknown): number | undefined {
  return intInRange(v, WEEKNIGHT_MINUTES_MIN, WEEKNIGHT_MINUTES_MAX);
}

export function sanitizeCarbLimit(v: unknown): number | undefined {
  return intInRange(v, CARB_LIMIT_MIN, CARB_LIMIT_MAX);
}

/** Known goal id, optional in-range carb limit; anything else is dropped. */
export function sanitizeDietaryGoal(v: unknown): DietaryGoal | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const src = v as Record<string, unknown>;
  if (!(DIETARY_GOAL_IDS as readonly unknown[]).includes(src.id)) return undefined;
  const goal: DietaryGoal = { id: src.id as DietaryGoalId };
  const limit = sanitizeCarbLimit(src.maxCarbsPerServing);
  if (limit !== undefined) {
    goal.maxCarbsPerServing = limit;
    if (src.carbLimitAtMost === true) goal.carbLimitAtMost = true;
  }
  return goal;
}

/** Value equality for profile fields (the goal is an object). */
export function sameKitchenProfileValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Keep only known fields with valid values. Anything else (unknown keys,
 * out-of-range numbers, stray text, `pantryFirst: false`) is dropped, so a
 * corrupt or hand-edited entry can never widen what the app reads or sends.
 */
export function sanitizeKitchenProfile(raw: unknown): KitchenProfile {
  const out: KitchenProfile = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  const servings = sanitizeHouseholdServings(src.householdServings);
  if (servings !== undefined) out.householdServings = servings;
  const minutes = sanitizeWeeknightMinutes(src.weeknightMaxMinutes);
  if (minutes !== undefined) out.weeknightMaxMinutes = minutes;
  if (src.pantryFirst === true) out.pantryFirst = true;
  const goal = sanitizeDietaryGoal(src.dietaryGoal);
  if (goal) out.dietaryGoal = goal;
  const swaps = sanitizeUsualSwaps(src.swaps);
  if (swaps) out.swaps = swaps;
  return out;
}

export function isKitchenProfileEmpty(p: KitchenProfile | null | undefined): boolean {
  return !p || KITCHEN_PROFILE_FIELDS.every((f) => p[f] === undefined);
}

export function setKitchenProfileField(
  p: KitchenProfile,
  field: KitchenProfileField,
  value: unknown
): KitchenProfile {
  return sanitizeKitchenProfile({ ...p, [field]: value });
}

export function clearKitchenProfileField(
  p: KitchenProfile,
  field: KitchenProfileField
): KitchenProfile {
  const next = { ...p };
  delete next[field];
  return sanitizeKitchenProfile(next);
}

/** Human value for review screens and "Remember this" cards. */
export function formatKitchenProfileValue(
  field: KitchenProfileField,
  value: KitchenProfile[KitchenProfileField]
): string {
  if (value === undefined) return 'Not set';
  switch (field) {
    case 'householdServings':
      return `${value} ${value === 1 ? 'serving' : 'servings'}`;
    case 'weeknightMaxMinutes':
      return `Under ${value} minutes`;
    case 'pantryFirst':
      return 'Use what I already have';
    case 'dietaryGoal':
      return formatDietaryGoal(value as DietaryGoal);
    case 'swaps':
      return (value as UsualSwap[]).map(formatSwap).join(', ');
  }
}

export function formatDietaryGoal(goal: DietaryGoal): string {
  const base = 'Keto-friendly';
  return goal.maxCarbsPerServing !== undefined
    ? `${base}, ${carbLimitWords({ grams: goal.maxCarbsPerServing, atMost: goal.carbLimitAtMost === true })} total carbs per serving`
    : base;
}

// ── How each preference was learned ─────────────────────────────

/**
 * - `preferences`: typed in My Kitchen → Preferences.
 * - `cheffy`: confirmed with "Remember this" after the cook said it in Cheffy.
 * - `suggestion`: accepted a suggestion based on the cook's own picks.
 * - `cheffy-auto`: the cook said it in Cheffy and automatic memory saved it
 *   (household size and weeknight dinner limit only; see `autoMemory.ts`).
 *   Builds from before automatic memory drop this note and keep the value.
 */
export const KITCHEN_MEMORY_SOURCES = ['preferences', 'cheffy', 'suggestion', 'cheffy-auto'] as const;
export type KitchenMemorySource = (typeof KITCHEN_MEMORY_SOURCES)[number];

export interface KitchenMemoryNote {
  source: KitchenMemorySource;
  /** Local calendar day it was saved, YYYY-MM-DD. Day precision is enough. */
  on: string;
}

export type KitchenProfileMeta = Partial<Record<KitchenProfileField, KitchenMemoryNote>>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD in local time. */
export function localDay(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Keep notes only for fields that are actually saved, with known sources and valid days. */
export function sanitizeKitchenProfileMeta(raw: unknown, profile: KitchenProfile): KitchenProfileMeta {
  const out: KitchenProfileMeta = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  for (const field of KITCHEN_PROFILE_FIELDS) {
    if (profile[field] === undefined) continue;
    const note = src[field] as Record<string, unknown> | undefined;
    if (!note || typeof note !== 'object') continue;
    const source = note.source;
    const on = note.on;
    if (
      typeof source === 'string' &&
      (KITCHEN_MEMORY_SOURCES as readonly string[]).includes(source) &&
      typeof on === 'string' &&
      DAY.test(on)
    ) {
      out[field] = { source: source as KitchenMemorySource, on };
    }
  }
  return out;
}

// ── Storage (this device, per account) ───────────────────────────

const STORAGE_PREFIX = 'zc.kitchenProfile.v1:';
const HEX_PUBKEY = /^[0-9a-f]{64}$/;

export interface ProfileStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `null` for anything that isn't a hex pubkey: no account, no key. */
export function kitchenProfileStorageKey(pubkey: string | null | undefined): string | null {
  const pk = String(pubkey ?? '')
    .trim()
    .toLowerCase();
  return HEX_PUBKEY.test(pk) ? STORAGE_PREFIX + pk : null;
}

/**
 * Stored shape. `meta` is additive (schema stays v1): builds from before
 * organic memory read `profile` and ignore it.
 */
interface StoredProfile {
  v: number;
  profile: KitchenProfile;
  meta?: KitchenProfileMeta;
}

export interface KitchenMemory {
  profile: KitchenProfile;
  meta: KitchenProfileMeta;
}

/** Profile plus how each field was learned. Safe when storage is missing, throws, or holds junk. */
export function readKitchenMemory(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined
): KitchenMemory {
  const empty = { profile: emptyKitchenProfile(), meta: {} };
  const key = kitchenProfileStorageKey(pubkey);
  if (!storage || !key) return empty;
  try {
    const raw = storage.getItem(key);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<StoredProfile>;
    // A newer schema written by a later build: don't guess at it.
    if (typeof parsed?.v !== 'number' || parsed.v > KITCHEN_PROFILE_SCHEMA_VERSION) {
      return empty;
    }
    const profile = sanitizeKitchenProfile(parsed.profile);
    return { profile, meta: sanitizeKitchenProfileMeta(parsed.meta, profile) };
  } catch {
    return empty;
  }
}

/** Safe when storage is missing, throws, or holds junk. */
export function readKitchenProfile(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined
): KitchenProfile {
  return readKitchenMemory(storage, pubkey).profile;
}

/**
 * Writes the sanitized profile (and notes for saved fields only); an empty
 * profile removes the entry. Returns false on failure.
 */
export function writeKitchenProfile(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined,
  profile: KitchenProfile,
  meta: KitchenProfileMeta = {}
): boolean {
  const key = kitchenProfileStorageKey(pubkey);
  if (!storage || !key) return false;
  const clean = sanitizeKitchenProfile(profile);
  const cleanMeta = sanitizeKitchenProfileMeta(meta, clean);
  try {
    if (isKitchenProfileEmpty(clean)) {
      storage.removeItem(key);
    } else {
      const stored: StoredProfile = { v: KITCHEN_PROFILE_SCHEMA_VERSION, profile: clean };
      if (Object.keys(cleanMeta).length) stored.meta = cleanMeta;
      storage.setItem(key, JSON.stringify(stored));
    }
    return true;
  } catch {
    return false;
  }
}
