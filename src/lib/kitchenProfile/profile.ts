/**
 * Cooking preferences ("kitchen profile"), Phase 1 beta.
 *
 * One small, structured profile that Cheffy, the Meal Planner and Nourish
 * read. Pure logic with no Svelte or DOM imports, so every rule is
 * unit-tested; `$lib/stores/kitchenProfile` wires it to the signed-in account.
 *
 * Where it lives: this device only, in localStorage under a key that
 * includes the account's hex pubkey. No relay sync, no server copy, no
 * learning from chats. Every field is optional; an empty profile is
 * stored as no profile at all.
 */

export const KITCHEN_PROFILE_SCHEMA_VERSION = 1;

/** Same bounds as the planner's `MealPlanPreferences.servings` parser. */
export const HOUSEHOLD_SERVINGS_MIN = 1;
export const HOUSEHOLD_SERVINGS_MAX = 24;
export const WEEKNIGHT_MINUTES_MIN = 5;
export const WEEKNIGHT_MINUTES_MAX = 240;

export const KITCHEN_PROFILE_FIELDS = [
  'householdServings',
  'weeknightMaxMinutes',
  'pantryFirst'
] as const;
export type KitchenProfileField = (typeof KITCHEN_PROFILE_FIELDS)[number];

export interface KitchenProfile {
  /** How many people the cook usually cooks for. */
  householdServings?: number;
  /** Longest total time the cook wants for a weeknight dinner, in minutes. */
  weeknightMaxMinutes?: number;
  /** Prefer recipes that use what is already in the pantry. Only `true` is stored. */
  pantryFirst?: true;
}

export const KITCHEN_PROFILE_LABELS: Record<KitchenProfileField, string> = {
  householdServings: 'Household servings',
  weeknightMaxMinutes: 'Weeknight dinners',
  pantryFirst: 'Pantry first'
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

/**
 * Keep only known fields with valid values. Anything else (unknown keys,
 * out-of-range numbers, strings, `pantryFirst: false`) is dropped, so a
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
  }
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

interface StoredProfile {
  v: number;
  profile: KitchenProfile;
}

/** Safe when storage is missing, throws, or holds junk. */
export function readKitchenProfile(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined
): KitchenProfile {
  const key = kitchenProfileStorageKey(pubkey);
  if (!storage || !key) return emptyKitchenProfile();
  try {
    const raw = storage.getItem(key);
    if (!raw) return emptyKitchenProfile();
    const parsed = JSON.parse(raw) as Partial<StoredProfile>;
    // A newer schema written by a later build: don't guess at it.
    if (typeof parsed?.v !== 'number' || parsed.v > KITCHEN_PROFILE_SCHEMA_VERSION) {
      return emptyKitchenProfile();
    }
    return sanitizeKitchenProfile(parsed.profile);
  } catch {
    return emptyKitchenProfile();
  }
}

/** Writes the sanitized profile; an empty profile removes the entry. Returns false on failure. */
export function writeKitchenProfile(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined,
  profile: KitchenProfile
): boolean {
  const key = kitchenProfileStorageKey(pubkey);
  if (!storage || !key) return false;
  const clean = sanitizeKitchenProfile(profile);
  try {
    if (isKitchenProfileEmpty(clean)) {
      storage.removeItem(key);
    } else {
      const stored: StoredProfile = { v: KITCHEN_PROFILE_SCHEMA_VERSION, profile: clean };
      storage.setItem(key, JSON.stringify(stored));
    }
    return true;
  } catch {
    return false;
  }
}
