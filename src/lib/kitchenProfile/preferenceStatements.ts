/**
 * Lasting cooking preferences stated in the cook's own message.
 *
 * The one reader behind both automatic memory (household size, weeknight
 * dinner limit) and the confirmation card (dietary goal, pantry first, and
 * every field when automatic memory is off). Same rules for both, so the
 * card never offers what automatic memory would refuse to save.
 *
 * Pure and local: no I/O, nothing is kept. It reads only text the cook
 * typed, never Cheffy's replies. When in doubt it returns nothing for that
 * field, and the saved preference is left alone.
 *
 * A clause is skipped when it is a question, a hypothetical or condition,
 * a negation, past tense, quoted or reported, about someone else, without
 * a first-person subject, approximate or a range, for this occasion only
 * ("tonight", "this week"), or tied to a day or occasion ("every Tuesday",
 * "when we have guests"). Day-specific preferences are not supported yet.
 * A field mentioned again in a doubtful clause (a question, hypothetical,
 * negation, past, unclear or someone else's), or with two different values,
 * is not read at all. A one-time or day-specific clause doesn't cast doubt
 * on a lasting one: "I usually cook for four, but tonight it's just two"
 * reads 4.
 */

import {
  parseCarbLimitPhrase,
  sanitizeHouseholdServings,
  sanitizeWeeknightMinutes,
  type DietaryGoal
} from './profile';

export type PreferenceStatement =
  | { field: 'householdServings'; value: number }
  | { field: 'weeknightMaxMinutes'; value: number }
  | { field: 'pantryFirst'; value: true }
  | { field: 'dietaryGoal'; value: DietaryGoal };

export type PreferenceStatementField = PreferenceStatement['field'];

/**
 * Longer messages are usually pasted text (a recipe headnote, an article),
 * not the cook talking about themselves.
 */
export const PREFERENCE_MESSAGE_MAX_CHARS = 400;

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12
};
const NUM =
  '((?<![\\d.,])\\d{1,3}(?![.,]?\\d)|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const ANY_NUM =
  '(?:(?<![\\d.,])\\d+(?![.,]\\d)|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';

function toNumber(token: string): number | undefined {
  const t = token.toLowerCase();
  return /^\d+$/.test(t) ? Number(t) : WORD_NUMBERS[t];
}

// ── Clause checks ────────────────────────────────────────────────

const QUESTION_START =
  /^\s*(?:do|does|did|should|shall|can|could|would|will|is|are|am|was|were|how|what|which|why|when|where|who|any|isn'?t|aren'?t|don'?t)\b/i;
const HYPOTHETICAL =
  /\b(?:if|unless|when|whenever|would|could|might|may|maybe|perhaps|probably|suppose|supposing|imagine|imagining|in case|someday|eventually|hope to|hoping to|plan(?:ning)? to|going to start|thinking (?:about|of)|consider(?:ing)?|wish|wonder(?:ing)?|let'?s say|pretend|hypothetically|guess|should i|should we)\b/i;
// "No more than 30 minutes" is a limit, not a negation.
const LIMIT_PHRASES =
  /\b(?:no more than|not more than|no longer than|not longer than|nothing over)\b/gi;
const NEGATION =
  /\b(?:not|never|no|nobody|none|neither|nor|without|stopped|quit|anymore|any more|no longer)\b|n't\b/i;
const PAST = /\b(?:used to|were|was|had been|back when|last (?:year|month|week|time)|ago)\b/i;
const REPORTED = /["“”]|\b(?:says?|said|told|tells|asks?|asked)\b/i;
const THIRD_PARTY =
  /\b(?:my|our|his|her|their)\s+(?:mom|mother|mum|dad|father|parents?|sister|brother|siblings?|friends?|neighbou?rs?|boss|co-?workers?|colleagues?|aunt|uncle|grand(?:ma|mother|pa|father|parents)|cousins?|roommates?|in-laws?|clients?|guests?|husband|wife|partner|spouse|boyfriend|girlfriend|son|daughter|kids?|children|child|baby|toddler|teens?)\b|\b(?:he|she|they|his|her|their|him|them)\b/i;
const FIRST_PERSON = /\b(?:i|i'm|i've|i'd|we|we're|we've|us|our|my|me)\b/i;
const UNCLEAR = new RegExp(
  [
    `\\b${ANY_NUM}\\s*(?:-|–|—|to|or|/)\\s*${ANY_NUM}\\b`,
    `\\d+\\s*-?ish\\b`,
    `\\b(?:about|around|roughly|approximately|approx|give or take|or so|sometimes|occasionally|depends|depending|ish|some nights)\\b`
  ].join('|'),
  'i'
);
// This occasion only. Wins over "usually" in the same clause: "for 2 people
// tonight and usually 4" is not a lasting "2".
const ONE_TIME =
  /\b(?:tonight|today|tomorrow|this (?:time|once|week'?s?|weekend|evening|morning|month|one time|party|occasion)|just (?:this once|for tonight|for today|for now)|for now|for this (?:party|dinner|meal|occasion|recipe)|next (?:week|weekend|time))\b/i;
// A day or an occasion: not a household-wide default.
const OCCASION =
  /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|holidays?|guests?|company|part(?:y|ies)|birthdays?|thanksgiving|christmas|easter|potlucks?|game days?|date nights?|meal prep|batch(?:es)?|special occasions?|visit(?:s|ing|ors)?)\b/i;

const STANDING = /\b(?:from now on|going forward|always|every (?:night|weeknight|week))\b/i;

type Verdict =
  | 'ok'
  /** Doesn't apply to the lasting preference, but casts no doubt on it. */
  | 'set-aside'
  /** No one owns it ("weeknight dinners under 30"): a value here is a conflict. */
  | 'unowned'
  /** Casts doubt: the field isn't read from this message at all. */
  | 'doubtful';

function normalize(text: string): string {
  return String(text || '')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function clauseVerdict(clause: string, inQuestion: boolean): Verdict {
  const c = normalize(clause);
  if (inQuestion || QUESTION_START.test(c)) return 'doubtful';
  if (HYPOTHETICAL.test(c)) return 'doubtful';
  if (NEGATION.test(c.replace(LIMIT_PHRASES, 'under'))) return 'doubtful';
  if (PAST.test(c)) return 'doubtful';
  if (REPORTED.test(clause)) return 'doubtful';
  if (THIRD_PARTY.test(c)) return 'doubtful';
  if (UNCLEAR.test(c)) return 'doubtful';
  if (ONE_TIME.test(c)) return 'set-aside';
  if (OCCASION.test(c)) return 'set-aside';
  // Who it's about: the cook ("I", "we", "our"), or an explicit standing
  // instruction ("from now on, plan for 3 people"). A bare imperative
  // ("keep dinners under 25 minutes") could be for this chat only.
  if (!FIRST_PERSON.test(c) && !STANDING.test(c)) return 'unowned';
  return 'ok';
}

/**
 * Sentences with their end punctuation, so questions can be told apart. A
 * point between digits ("1.5 hours") is part of a number, not a sentence end.
 */
function sentences(text: string): string[] {
  return text.match(/(?:[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? [];
}

/**
 * An explicit ask not to save, anywhere in the message: "please don't save
 * this", "don't remember this: …", "…but don't remember that", "no need to
 * remember", "I don't want you to remember this", "I'd rather you didn't
 * save that". It wins over every statement in the message. "Don't forget"
 * asks the opposite, and "I don't remember…" is the cook forgetting, not an
 * instruction, so neither counts.
 */
const MEMORY_VERB = '(?:save|remember|store|memori[sz]e|record|note)';
const REFUSAL = new RegExp(
  [
    `(?<!\\b(?:i|we)\\s)(?<!\\b(?:i|we)\\s(?:just|really|honestly|truly)\\s)\\b(?:do not|don'?t|dont|never|please don'?t|pls don'?t)\\s+(?:ever\\s+)?${MEMORY_VERB}\\b`,
    `\\b(?:no need|not necessary|there'?s no need)\\s+to\\s+${MEMORY_VERB}\\b`,
    `\\b(?:you\\s+)?(?:shouldn'?t|should not|mustn'?t|must not|needn'?t)\\s+${MEMORY_VERB}\\b`,
    `\\bnot\\s+(?:something\\s+)?(?:for you\\s+)?to\\s+${MEMORY_VERB}\\b`,
    `\\b(?:don'?t|do not|never)\\s+(?:add|put|keep)\\s+(?:this|that|it)\\s+(?:in|to|into)\\s+(?:your\\s+|my\\s+)?(?:memory|preferences|profile)\\b`,
    `\\b(?:don'?t|do not|never)\\s+(?:make|set)\\s+(?:this|that|it)\\s+(?:my|the|a)\\s+default\\b`,
    // "I don't want you to remember this", "we don't need Cheffy to save it"
    `\\b(?:i|we)\\s+(?:really\\s+)?(?:do not|don'?t|dont)\\s+(?:really\\s+)?(?:want|need|wish)\\s+(?:you|cheffy|it|this|that)\\s+to\\s+(?:ever\\s+)?${MEMORY_VERB}\\b`,
    // "I don't want this remembered", "we don't want that saved"
    `\\b(?:i|we)\\s+(?:do not|don'?t|dont)\\s+want\\s+(?:this|that|it)\\s+(?:remembered|saved|stored|recorded|noted|memori[sz]ed)\\b`,
    // "I'd rather you didn't remember this", "I would prefer not to save it"
    `\\b(?:i'?d|i would|we'?d|we would)\\s+(?:rather|prefer)\\s+(?:that\\s+)?(?:you\\s+|cheffy\\s+)?(?:not|didn'?t|did not)\\s+(?:to\\s+)?${MEMORY_VERB}\\b`
  ].join('|'),
  'i'
);

/** True when the message asks Cheffy not to save anything from it. */
export function refusesMemory(message: string): boolean {
  return REFUSAL.test(normalize(message || ''));
}

// Clauses: semicolons, "but", and "and"/"although" when a habit word
// follows ("…tonight and usually 4"). Commas and colons stay inside a
// clause, so "Just for tonight, keep weeknight dinners under 15 minutes",
// "Tonight: I cook for four" and "My mom said: I usually cook for six"
// each keep the context that governs them.
const CLAUSE_SPLIT =
  /;|\bbut\b|\b(?:and|although|though|while|whereas)\b(?=\s+(?:(?:i|we)\s+)?(?:usually|normally|generally|typically|always|most nights|otherwise|in general)\b)/i;

function clauses(sentence: string): string[] {
  return sentence
    .replace(/[.!?]+\s*$/, '')
    .split(CLAUSE_SPLIT)
    .map((c) => c.trim().replace(/^,\s*|,\s*$/g, ''))
    .filter(Boolean);
}

// ── Household size ───────────────────────────────────────────────

// What may follow the number: an optional unit for people, then the end
// of the clause, a comma, or a habit word. So "cook for 15 minutes",
// "cook for 2 to 4 people", "cook for 4 more minutes", "cook for 2 lbs"
// and "cook for 8 guests" never read as a household size.
const PEOPLE = '(?:\\s+(?:people|persons|adults|of us|servings|portions))?';
const AFTER = `${PEOPLE}(?=\\s*(?:$|,|\\b(?:usually|now|most nights|every night|these days|nowadays|at home|from now on|going forward|in general)\\b))`;
const HABIT =
  '(?:usually\\s+|always\\s+|normally\\s+|generally\\s+|typically\\s+|mostly\\s+|now\\s+)?';
const SERVINGS = [
  new RegExp(
    `\\b(?:i|we)\\s+${HABIT}(?:cook|make (?:dinner|meals|food)|plan (?:dinner|meals))\\s+for\\s+${NUM}${AFTER}`,
    'i'
  ),
  new RegExp(
    `\\b(?:we're|we are)\\s+(?:now\\s+|still\\s+)?a\\s+(?:family|household)\\s+of\\s+${NUM}${AFTER}`,
    'i'
  ),
  new RegExp(
    `\\b(?:our|my)\\s+(?:family|household)\\s+(?:is|has)\\s+(?:now\\s+)?${NUM}${AFTER}`,
    'i'
  ),
  new RegExp(
    `\\bthere(?:'s| is| are)\\s+(?:now\\s+)?${NUM}\\s+of\\s+us\\b(?=\\s*(?:$|,|\\b(?:now|at home)\\b))`,
    'i'
  ),
  new RegExp(
    `\\b(?:from now on|going forward)\\b[^.!?\\n]{0,30}?\\bfor\\s+${NUM}\\s+(?:people|of us|servings)\\b(?=\\s*(?:$|,))`,
    'i'
  )
];
// "…tonight and usually 4": the habit half of a split clause, right after a
// household-size mention in the same sentence.
const SERVINGS_ELLIPSIS = new RegExp(
  `^(?:(?:i|we)\\s+)?(?:usually|normally|generally|typically|always|otherwise|in general)\\s+(?:(?:cook|make it)\\s+for\\s+)?${NUM}${PEOPLE}$`,
  'i'
);

/** Two different values stated in one clause: the field isn't read from the message. */
const CONFLICT = Symbol('conflict');
type ClauseValue<T> = T | undefined | typeof CONFLICT;

/**
 * Every value the patterns find in the clause, not just the first: "we
 * usually cook for 4, we usually cook for 6" is a conflict, and so is a
 * second value outside the profile's bounds.
 */
function allValuesIn(
  clause: string,
  patterns: RegExp[],
  toValue: (token: string) => number | undefined
): ClauseValue<number> {
  const c = normalize(clause);
  const values = new Set<number | undefined>();
  for (const re of patterns) {
    for (const m of c.matchAll(new RegExp(re.source, 'gi'))) values.add(toValue(m[1]));
  }
  if (values.size > 1) return CONFLICT;
  return values.size ? [...values][0] : undefined;
}

function servingsIn(clause: string): ClauseValue<number> {
  return allValuesIn(clause, SERVINGS, (t) => sanitizeHouseholdServings(toNumber(t)));
}

/** True when the clause names a number of people at all, valid or not. */
const SERVINGS_MENTION = new RegExp(
  `\\b(?:cook(?:s|ing)?|make|making|plan(?:ning)?)\\s+(?:dinner\\s+|meals\\s+|food\\s+)?for\\s+${ANY_NUM}\\b(?!\\s*(?:min|mins|minutes?|hours?|hrs?|h|secs?|seconds?)\\b)|\\b(?:family|household)\\s+(?:of|is|has)\\s+(?:now\\s+)?${ANY_NUM}\\b|\\b${ANY_NUM}\\s+(?:people|of us|persons|guests|adults|kids)\\b`,
  'i'
);

// ── Weeknight dinner limit ───────────────────────────────────────

const LIMIT = '(?:under|within|less than|no more than|not more than|at most|max(?:imum)?|in)';
const MINUTES = '((?<![\\d.,])\\d{1,3}(?![.,]?\\d))\\s*(?:min|mins|minutes)\\b';
const WEEKNIGHT = [
  new RegExp(
    `\\bweeknight(?:s| dinners?| meals?)?\\b[^.!?\\n]{0,40}?\\b${LIMIT}\\s+${MINUTES}`,
    'i'
  ),
  new RegExp(`\\b${LIMIT}\\s+${MINUTES}[^.!?\\n]{0,30}?\\bweeknights?\\b`, 'i')
];
const WEEKNIGHT_MENTION =
  /\bweeknights?\b[^.!?\n]{0,40}?\b\d{1,3}\s*(?:min|mins|minutes)\b|\b\d{1,3}\s*(?:min|mins|minutes)\b[^.!?\n]{0,30}?\bweeknights?\b/i;

function minutesIn(clause: string): ClauseValue<number> {
  return allValuesIn(clause, WEEKNIGHT, (t) => sanitizeWeeknightMinutes(Number(t)));
}

// ── Pantry first ─────────────────────────────────────────────────

const PANTRY =
  /\b(?:i|we) (?:like|prefer|want|try) (?:to )?(?:use|cook with|cooking with|using) (?:what(?:'s| is| i| we)?|ingredients) (?:i |we )?(?:already )?(?:have|in (?:my|our|the) pantry)\b|\bpantry[- ]first\b|\b(?:use|cook from) (?:my|our) pantry (?:first|when (?:i|we) can)\b/i;

// ── Dietary goal (keto-friendly is the only supported goal) ──────

const DIET = '(?:keto(?:[- ]friendly)?|ketogenic|low[- ]?carb)';
const DIET_NATURAL = [
  // "I eat keto", "we follow a low-carb diet", "I do keto"
  new RegExp(
    `\\b(?:i|we)\\s+(?:mostly\\s+|usually\\s+|now\\s+|also\\s+|strictly\\s+)?(?:eat|do|follow|cook)\\s+(?:a\\s+|the\\s+)?(?:strict\\s+)?${DIET}\\b`,
    'i'
  ),
  // "I'm following a low-carb diet", "I'm on keto", "I'm trying to eat keto"
  new RegExp(
    `\\b(?:i'm|i am|we're|we are)\\s+(?:now\\s+|currently\\s+|still\\s+)?(?:on|following|doing|eating|trying to (?:eat|follow|stay|keep|do)|trying)\\s+(?:a\\s+|the\\s+)?(?:strict\\s+)?${DIET}\\b`,
    'i'
  ),
  // "I'm keto"
  new RegExp(`\\b(?:i'm|i am|we're|we are)\\s+(?:now\\s+|strictly\\s+)?${DIET}\\b`, 'i'),
  // "I've gone keto"
  new RegExp(`\\b(?:i|we)(?:'ve| have)\\s+(?:gone|been)\\s+${DIET}\\b`, 'i'),
  // "I try to eat keto", "we keep it low carb"
  new RegExp(
    `\\b(?:i|we)\\s+(?:try|aim|keep it|keep things|stick)\\s+(?:to\\s+)?(?:eat\\s+|stay\\s+|keep\\s+|with\\s+)?${DIET}\\b`,
    'i'
  )
];
// An explicit ask: "remember that I eat keto", "save keto as my goal". The
// only dietary statements read while automatic memory's flag is off.
const DIET_EXPLICIT = [
  new RegExp(
    `\\b(?:remember|save|note|keep in mind|don'?t forget)\\b[^.!?\\n]{0,60}?\\b${DIET}\\b`,
    'i'
  ),
  new RegExp(
    `\\b${DIET}\\b[^.!?\\n]{0,60}?\\b(?:remember (?:that|this|it)|save (?:that|this|it)|keep (?:that|this|it) in mind)\\b`,
    'i'
  )
];
const DIET_MENTION = new RegExp(`\\b${DIET}\\b`, 'i');
const NET_CARBS = /\bnet[- ]carbs?\b/i;
const CARB_NUMBER = /\d{1,3}\s*(?:g|grams?)\b[^.!?\n]{0,20}?\bcarbs?\b/i;

/** The goal stated in this clause, or undefined. A total-carb limit in the clause is kept. */
function dietIn(clause: string, natural: boolean): DietaryGoal | undefined {
  const c = normalize(clause);
  const patterns = natural ? [...DIET_NATURAL, ...DIET_EXPLICIT] : DIET_EXPLICIT;
  if (!patterns.some((re) => re.test(c))) return undefined;
  // Net carbs aren't supported (Nourish estimates total carbs): no limit.
  if (NET_CARBS.test(c) || !CARB_NUMBER.test(c)) return { id: 'keto' };
  const limit = parseCarbLimitPhrase(c);
  if (!limit) return undefined;
  const goal: DietaryGoal = { id: 'keto', maxCarbsPerServing: limit.grams };
  if (limit.atMost) goal.carbLimitAtMost = true;
  return goal;
}

// ── Reader ───────────────────────────────────────────────────────

const FIELDS: PreferenceStatementField[] = [
  'householdServings',
  'weeknightMaxMinutes',
  'pantryFirst',
  'dietaryGoal'
];

function mentions(field: PreferenceStatementField, clause: string): boolean {
  switch (field) {
    case 'householdServings':
      return SERVINGS_MENTION.test(clause);
    case 'weeknightMaxMinutes':
      return WEEKNIGHT_MENTION.test(clause);
    case 'pantryFirst':
      return PANTRY.test(clause);
    case 'dietaryGoal':
      return DIET_MENTION.test(clause);
  }
}

function read(field: PreferenceStatementField, clause: string, natural: boolean): unknown {
  switch (field) {
    case 'householdServings':
      return servingsIn(clause);
    case 'weeknightMaxMinutes':
      return minutesIn(clause);
    case 'pantryFirst':
      return PANTRY.test(normalize(clause)) ? true : undefined;
    case 'dietaryGoal':
      return dietIn(clause, natural);
  }
}

/**
 * At most one value per field, each stated clearly and lastingly by the
 * cook. Values are within the profile's bounds (the editor's validation).
 */
export function readPreferenceStatements(
  message: string,
  opts: {
    /**
     * Read natural dietary statements ("I eat keto"). Off: only an explicit
     * "remember … keto" ask, as before automatic memory.
     */
    naturalDiet?: boolean;
  } = {}
): PreferenceStatement[] {
  const natural = opts.naturalDiet !== false;
  const text = normalize(message);
  if (!text || text.length > PREFERENCE_MESSAGE_MAX_CHARS) return [];
  // "Please don't save this" covers the whole message, card included.
  if (REFUSAL.test(text)) return [];
  const found = new Map<PreferenceStatementField, string[]>();
  const doubt = new Set<PreferenceStatementField>();
  const keep = (field: PreferenceStatementField, value: unknown) => {
    const list = found.get(field) ?? [];
    list.push(JSON.stringify(value));
    found.set(field, list);
  };
  for (const sentence of sentences(text)) {
    const question = /\?\s*$/.test(sentence);
    const parts = clauses(sentence);
    const sentenceFirstPerson = FIRST_PERSON.test(sentence);
    let servingsJustMentioned = false;
    for (const clause of parts) {
      const verdict = clauseVerdict(clause, question);
      // "…tonight and usually 4": read the habit half on its own.
      if (servingsJustMentioned && sentenceFirstPerson && !question) {
        const m = normalize(clause).match(SERVINGS_ELLIPSIS);
        const v = m ? sanitizeHouseholdServings(toNumber(m[1])) : undefined;
        if (v !== undefined) {
          keep('householdServings', v);
          servingsJustMentioned = false;
          continue;
        }
      }
      servingsJustMentioned = SERVINGS_MENTION.test(clause);
      for (const field of FIELDS) {
        if (!mentions(field, clause)) continue;
        const value = read(field, clause, natural);
        if (verdict === 'doubtful' || value === CONFLICT) {
          doubt.add(field);
          continue;
        }
        if (verdict === 'unowned' && value !== undefined) {
          doubt.add(field);
          continue;
        }
        if (verdict !== 'ok' || value === undefined) continue;
        keep(field, value);
      }
    }
  }
  const out: PreferenceStatement[] = [];
  for (const field of FIELDS) {
    const values = [...new Set(found.get(field) ?? [])];
    if (values.length !== 1 || doubt.has(field)) continue;
    out.push({ field, value: JSON.parse(values[0]) } as PreferenceStatement);
  }
  return out;
}

/** True when the cook's message mentions net carbs (not supported: total carbs only). */
export function mentionsNetCarbs(text: string): boolean {
  return NET_CARBS.test(text || '');
}
