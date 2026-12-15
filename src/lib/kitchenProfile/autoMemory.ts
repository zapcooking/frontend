/**
 * Automatic cooking memory for Cheffy (beta).
 *
 * Reads only the cook's own submitted message, on the device, and picks
 * out at most two lasting facts: how many people they usually cook for and
 * their weeknight dinner time limit. Nothing here reads Cheffy's replies,
 * calls a server, or keeps message text: the result is a field and a
 * validated number, nothing else.
 *
 * The rules are in `preferenceStatements.ts`, shared with the
 * confirmation card, so the two never disagree. When in doubt, nothing is
 * saved and nothing is offered.
 *
 * Dietary goals and pantry-first are never saved automatically.
 */

import { readPreferenceStatements, PREFERENCE_MESSAGE_MAX_CHARS } from './preferenceStatements';
import { sameKitchenProfileValue, type KitchenProfile } from './profile';

export const AUTO_MEMORY_FIELDS = ['householdServings', 'weeknightMaxMinutes'] as const;
export type AutoMemoryField = (typeof AUTO_MEMORY_FIELDS)[number];

export interface AutoMemoryValue {
  field: AutoMemoryField;
  value: number;
}

export const AUTO_MEMORY_MAX_CHARS = PREFERENCE_MESSAGE_MAX_CHARS;

/**
 * The lasting household size and weeknight dinner limit stated clearly in
 * the cook's message (`readPreferenceStatements`), at most one each.
 */
export function detectAutoMemory(message: string): AutoMemoryValue[] {
  return readPreferenceStatements(message).filter(
    (s): s is AutoMemoryValue =>
      (AUTO_MEMORY_FIELDS as readonly string[]).includes(s.field) && typeof s.value === 'number'
  );
}

/** Only values that differ from what is saved. Repeating a saved value changes nothing. */
export function pendingAutoMemory(profile: KitchenProfile, message: string): AutoMemoryValue[] {
  return detectAutoMemory(message).filter((v) => !sameKitchenProfileValue(profile[v.field], v.value));
}

/** Compact wording for the inline notice: "cooking for 4", "weeknight dinners under 30 min". */
export function autoMemoryPhrase(field: AutoMemoryField, value: number): string {
  return field === 'householdServings'
    ? `cooking for ${value}`
    : `weeknight dinners under ${value} min`;
}
