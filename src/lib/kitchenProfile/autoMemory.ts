/**
 * Automatic cooking memory for Cheffy (beta).
 *
 * Reads only the cook's own submitted message, on the device, and picks
 * out at most two lasting facts: how many people they usually cook for and
 * their weeknight dinner time limit. Nothing here reads Cheffy's replies,
 * calls a server, or keeps message text: the result is a field and a
 * validated number, nothing else.
 *
 * It is deliberately stricter than the "Remember this" card
 * (`detectRememberSuggestions`), because nothing is confirmed by a tap:
 * a clause is skipped when it is a question, a hypothetical or condition,
 * a negation, past tense, about someone else, quoted, approximate, a range,
 * or for this occasion only ("tonight", "this week"). If any skipped clause
 * or a second clause names a value for the same field, that field is left
 * alone. When in doubt, nothing is saved; the card still offers it.
 *
 * Dietary goals and pantry-first are never saved automatically.
 */

import {
  detectRememberSuggestions,
  preferenceClauses,
  preferenceStatementKind
} from './cheffy';
import { sameKitchenProfileValue, type KitchenProfile } from './profile';

export const AUTO_MEMORY_FIELDS = ['householdServings', 'weeknightMaxMinutes'] as const;
export type AutoMemoryField = (typeof AUTO_MEMORY_FIELDS)[number];

export interface AutoMemoryValue {
  field: AutoMemoryField;
  value: number;
}

/**
 * Longer messages are usually pasted text (a recipe headnote, an article),
 * not the cook talking about themselves.
 */
export const AUTO_MEMORY_MAX_CHARS = 400;

const NUMBER_WORD =
  '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\d+)';

// A question, even without the question mark.
const QUESTION_START =
  /^\s*(?:do|does|did|should|shall|can|could|would|will|is|are|am|was|were|how|what|which|why|when|where|who|any|isn'?t|aren'?t|don'?t)\b/i;
// Hypotheticals and conditions.
const HYPOTHETICAL =
  /\b(?:if|unless|when|whenever|would|could|might|may|maybe|perhaps|probably|suppose|supposing|imagine|imagining|in case|someday|eventually|hope to|hoping to|plan(?:ning)? to|going to start|thinking (?:about|of)|consider(?:ing)?|wish|wonder(?:ing)?|let'?s say|pretend|hypothetically|guess)\b/i;
// "No more than 30 minutes" is a limit, not a negation.
const LIMIT_PHRASES = /\b(?:no more than|not more than|no longer than|not longer than|nothing over)\b/gi;
const NEGATION =
  /\b(?:not|never|no|nobody|none|neither|nor|without|stopped|quit|anymore|any more)\b|n't\b/i;
const PAST = /\b(?:used to|were|was|had been|back when|last (?:year|month|week|time))\b/i;
// Reported or quoted speech.
const REPORTED = /["“”]|\b(?:says?|said|told|tells|asks?|asked)\b/i;
// About someone else's household.
const THIRD_PARTY =
  /\b(?:my|our|his|her|their)\s+(?:mom|mother|mum|dad|father|parents?|sister|brother|siblings?|friends?|neighbou?rs?|boss|co-?workers?|colleagues?|aunt|uncle|grand(?:ma|mother|pa|father|parents)|cousins?|roommates?|in-laws?|clients?|guests?)\b|\b(?:he|she|they|his|her|their)\b/i;
const FIRST_PERSON = /\b(?:i|i'm|i've|we|we're|we've|us|our|my)\b/i;
// Approximate or more than one value.
const UNCLEAR = new RegExp(
  [
    `\\b${NUMBER_WORD}\\s*(?:-|–|—|to|or|/)\\s*${NUMBER_WORD}\\b`,
    `\\d+\\s*-?ish\\b`,
    `\\b(?:about|around|roughly|approximately|approx|give or take|or so|sometimes|occasionally|depends|depending)\\b`
  ].join('|'),
  'i'
);
// A head count tied to an occasion or day is not the household.
const OCCASION =
  /\b(?:on|for|at|over)\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|holidays?|parties|special occasions?|guests|company|thanksgiving|christmas|easter|game days?)\b/i;

function normalize(text: string): string {
  return String(text || '')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Why a clause can't be saved without a tap, or null when it can. */
export function autoMemoryClauseBlocker(clause: string): string | null {
  const c = normalize(clause);
  if (QUESTION_START.test(c)) return 'question';
  if (HYPOTHETICAL.test(c)) return 'hypothetical';
  if (NEGATION.test(c.replace(LIMIT_PHRASES, 'under'))) return 'negation';
  if (PAST.test(c)) return 'past';
  if (REPORTED.test(clause)) return 'reported';
  if (THIRD_PARTY.test(c)) return 'someone else';
  if (!FIRST_PERSON.test(c)) return 'no first person';
  if (UNCLEAR.test(c)) return 'unclear';
  if (preferenceStatementKind(c) === 'one-time') return 'one-time';
  return null;
}

/** Sentences with their end punctuation, so questions can be told apart. */
function sentences(text: string): string[] {
  return text.match(/[^.!?\n]+[.!?]*/g) ?? [];
}

function valuesIn(clause: string): AutoMemoryValue[] {
  const out: AutoMemoryValue[] = [];
  for (const s of detectRememberSuggestions(clause)) {
    if ((AUTO_MEMORY_FIELDS as readonly string[]).includes(s.field) && typeof s.value === 'number') {
      out.push({ field: s.field as AutoMemoryField, value: s.value });
    }
  }
  return out;
}

/**
 * The lasting household size and weeknight dinner limit stated clearly in
 * the cook's message, at most one value per field. Values are already
 * within the profile's bounds (same validation as the editor).
 */
export function detectAutoMemory(message: string): AutoMemoryValue[] {
  const text = normalize(message);
  if (!text || text.length > AUTO_MEMORY_MAX_CHARS) return [];
  const accepted = new Map<AutoMemoryField, Set<number>>();
  const doubtful = new Set<AutoMemoryField>();
  for (const sentence of sentences(text)) {
    const question = /\?\s*$/.test(sentence);
    for (const clause of preferenceClauses(sentence)) {
      const found = valuesIn(clause);
      if (!found.length) continue;
      let blocked = question || autoMemoryClauseBlocker(clause) !== null;
      // "for 4 on weekends" is an occasion, not the household.
      if (!blocked && OCCASION.test(clause) && found.some((v) => v.field === 'householdServings')) {
        blocked = true;
      }
      for (const v of found) {
        if (blocked) doubtful.add(v.field);
        else {
          const set = accepted.get(v.field) ?? new Set<number>();
          set.add(v.value);
          accepted.set(v.field, set);
        }
      }
    }
  }
  const out: AutoMemoryValue[] = [];
  for (const field of AUTO_MEMORY_FIELDS) {
    const values = accepted.get(field);
    // Two different values, or the same field also in a doubtful clause: unclear.
    if (!values || values.size !== 1 || doubtful.has(field)) continue;
    out.push({ field, value: [...values][0] });
  }
  return out;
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
