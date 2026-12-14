/**
 * Cooking preferences in Cheffy chat.
 *
 * Client side: decide which saved fields apply to the message being sent,
 * drop any the message itself overrides, and build the minimal structured
 * payload. Server side: validate that payload strictly and turn it into
 * one system note. Both halves live here (pure, no I/O, no server-only
 * imports) so the tests can prove the two agree.
 *
 * Nothing here reads model output. "Remember this" suggestions come only
 * from the cook's own message, and saving one always takes a tap.
 */

import {
  sameKitchenProfileValue,
  parseCarbLimitPhrase,
  sanitizeDietaryGoal,
  sanitizeHouseholdServings,
  sanitizeWeeknightMinutes,
  type DietaryGoal,
  type KitchenProfile,
  type KitchenProfileField
} from './profile';

export type CheffyProfileMode = 'chat' | 'prompt' | 'hungry' | 'format';

/** The wire shape: only fields that apply to this message. */
export interface CheffyProfilePayload {
  householdServings?: number;
  weeknightMaxMinutes?: number;
  pantryFirst?: true;
  /** Only with the separate "Share my dietary goal" opt-in. */
  dietaryGoal?: DietaryGoal;
}

export interface CheffyProfileApplicability {
  /** Set, relevant and not overridden: these are sent. */
  applies: KitchenProfileField[];
  /** Set and relevant, but this message or an earlier one in the chat asks for something else. Not sent. */
  overridden: KitchenProfileField[];
  /**
   * The subset of `overridden` that comes only from an earlier message in
   * this chat: a one-time request keeps winning until the chat is cleared.
   */
  chatOnly: KitchenProfileField[];
  /**
   * The saved dietary goal applies to this message but the cook hasn't
   * turned on "Share my dietary goal", so it is not sent. Never in `applies`.
   */
  withheld: KitchenProfileField[];
}

// ── Relevance ────────────────────────────────────────────────────

const RECIPE_REQUEST =
  /\b(recipes?|cook|cooking|make|making|dinners?|suppers?|lunch(?:es)?|breakfasts?|brunch|meals?|dish(?:es)?|ideas?|tonight|suggest|plan|menu|what should (?:i|we) (?:eat|have|make))\b/i;
const DINNER_REQUEST = /\b(dinners?|suppers?|tonight|weeknights?)\b/i;
// Technique / how-to questions ("How do I cook rice?", "How do I safely
// reheat dinner?", "Why is my bread dense?") mention cooking words but
// aren't asking for a recipe, so they get no preferences…
const TECHNIQUE_QUESTION =
  /^\s*(?:how\b|why\b|when\b|is it\b|is this\b|are\b|can (?:i|you)\b|could i\b|should (?:i|we)\b|do (?:i|we|you)\b|does\b|what(?:'s| is| are) (?:the|a|an)\b|what temp)/i;
// …unless they also ask for a recipe or idea outright ("How about a dinner
// recipe for tonight?", "Can you suggest a quick dinner?").
const EXPLICIT_RECIPE_ASK =
  /\b(?:recipes?|ideas?|suggest(?:ions?)?|recommend(?:ations?)?|meal plan|menu|what (?:should|can|could) (?:i|we) (?:eat|have|make|cook)|give me|make me|how about)\b/i;

function isRecipeRequest(prompt: string): boolean {
  if (!RECIPE_REQUEST.test(prompt)) return false;
  return !TECHNIQUE_QUESTION.test(prompt) || EXPLICIT_RECIPE_ASK.test(prompt);
}

// ── One-off overrides in the message ─────────────────────────────

const NUMBER_WORDS =
  '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a dozen)';
// A number followed by a time unit is a duration ("cooks for 20 minutes"), not a head count.
const NOT_TIME_UNIT = '(?!\\s*(?:min|mins|minutes?|hours?|hrs?|h|secs?|seconds?)\\b)';
const SERVINGS_OVERRIDE = new RegExp(
  [
    `\\b(?:for|serves?|serving|feeds?|feeding)\\s+(?:about\\s+|around\\s+)?${NUMBER_WORDS}\\b${NOT_TIME_UNIT}`,
    `\\b${NUMBER_WORDS}\\s+(?:people|persons|servings|portions|guests|adults|kids)\\b`,
    `\\bjust (?:me|myself)\\b`,
    `\\b(?:for a crowd|for a party|potluck|double (?:the )?batch|meal prep)\\b`
  ].join('|'),
  'i'
);
const TIME_OVERRIDE =
  /\b\d+\s*(?:-|to)?\s*\d*\s*(?:min|mins|minutes?|hours?|hrs?|h)\b|\b(?:half an hour|an hour|slow[- ]cook(?:er|ed)?|crock ?pot|braise|braised|no rush|take my time|all day|weekend project|low and slow)\b/i;
// The cook asks for something that isn't keto this time.
const DIET_OVERRIDE =
  /\b(?:not keto|non[- ]keto|no keto|cheat (?:day|meal|night)|carb[- ]?load(?:ing)?|high[- ]carb|forget (?:the |my )?(?:keto|low[- ]carb|diet))\b/i;
const PANTRY_OVERRIDE =
  /\b(?:(?:i'?ll|we'?ll|happy to|going) (?:go )?shop(?:ping)?|buy whatever|special occasion|don'?t (?:worry|care) about (?:my |the )?pantry|ignore (?:my |the )?pantry)\b/i;

/**
 * Fields overridden by the cook's earlier messages in the current chat.
 * Derived from the thread on screen, so it resets with "Start over" and is
 * never stored.
 */
export function chatOverrides(earlierMessages: readonly string[] | undefined): Set<KitchenProfileField> {
  const out = new Set<KitchenProfileField>();
  for (const m of earlierMessages ?? []) for (const f of messageOverrides(m)) out.add(f);
  return out;
}

export function messageOverrides(prompt: string): Set<KitchenProfileField> {
  const out = new Set<KitchenProfileField>();
  const text = prompt || '';
  if (SERVINGS_OVERRIDE.test(text)) out.add('householdServings');
  if (TIME_OVERRIDE.test(text)) out.add('weeknightMaxMinutes');
  if (PANTRY_OVERRIDE.test(text)) out.add('pantryFirst');
  if (DIET_OVERRIDE.test(text)) out.add('dietaryGoal');
  return out;
}

/**
 * Which saved fields matter for this message.
 *
 * - format mode (reformat a pasted recipe): none.
 * - Surprise Me: servings and pantry-first; it may not be a dinner, so the
 *   weeknight-dinner time limit stays out.
 * - chat: servings and pantry-first for recipe or meal requests, the time
 *   limit only when the message is about dinner / tonight / a weeknight.
 *   A cooking or technique question ("how long do I boil an egg?", "how do
 *   I cook rice?") gets nothing unless it also asks for a recipe or idea.
 */
export function cheffyProfileApplicability(
  profile: KitchenProfile,
  input: {
    prompt: string;
    mode: CheffyProfileMode;
    /** The cook's own earlier messages in this chat (oldest first). */
    earlierMessages?: readonly string[];
    /** The separate opt-in for the dietary goal. Off unless the cook turned it on. */
    shareDietaryGoal?: boolean;
  }
): CheffyProfileApplicability {
  const relevant: KitchenProfileField[] = [];
  const prompt = input.prompt || '';
  if (input.mode !== 'format') {
    const hungry = input.mode === 'hungry';
    // "I have: eggs, rice" is the ingredient-list request Cheffy already treats as a recipe ask.
    const ingredientList = /\bi have:?\s/i.test(prompt);
    const recipeish = hungry || ingredientList || isRecipeRequest(prompt);
    if (recipeish && profile.householdServings !== undefined) relevant.push('householdServings');
    if (
      !hungry &&
      recipeish &&
      DINNER_REQUEST.test(prompt) &&
      profile.weeknightMaxMinutes !== undefined
    ) {
      relevant.push('weeknightMaxMinutes');
    }
    if (recipeish && profile.pantryFirst) relevant.push('pantryFirst');
    if (recipeish && profile.dietaryGoal) relevant.push('dietaryGoal');
  }
  const now = overridesFor(input.mode, prompt);
  const earlier =
    input.mode === 'format' ? new Set<KitchenProfileField>() : chatOverrides(input.earlierMessages);
  const overridden = (f: KitchenProfileField) => now.has(f) || earlier.has(f);
  // The goal needs its own opt-in on top of "Use my cooking preferences".
  const withheld = (f: KitchenProfileField) => f === 'dietaryGoal' && input.shareDietaryGoal !== true;
  return {
    applies: relevant.filter((f) => !overridden(f) && !withheld(f)),
    overridden: relevant.filter(overridden),
    chatOnly: relevant.filter((f) => earlier.has(f) && !now.has(f)),
    withheld: relevant.filter((f) => !overridden(f) && withheld(f))
  };
}

function overridesFor(mode: CheffyProfileMode, prompt: string): Set<KitchenProfileField> {
  // Surprise Me sends a fixed server-side prompt; nothing the cook typed applies.
  return mode === 'hungry' ? new Set() : messageOverrides(prompt);
}

/** Only the applicable fields. `undefined` when nothing applies, so the key is left out. */
export function buildCheffyProfilePayload(
  profile: KitchenProfile,
  applies: readonly KitchenProfileField[]
): CheffyProfilePayload | undefined {
  const out: CheffyProfilePayload = {};
  if (applies.includes('householdServings') && profile.householdServings !== undefined) {
    out.householdServings = profile.householdServings;
  }
  if (applies.includes('weeknightMaxMinutes') && profile.weeknightMaxMinutes !== undefined) {
    out.weeknightMaxMinutes = profile.weeknightMaxMinutes;
  }
  if (applies.includes('pantryFirst') && profile.pantryFirst) out.pantryFirst = true;
  if (applies.includes('dietaryGoal') && profile.dietaryGoal) {
    out.dietaryGoal = { ...profile.dietaryGoal };
  }
  return Object.keys(out).length ? out : undefined;
}

// ── Server side ──────────────────────────────────────────────────

/**
 * Strict parse of the request field. Unknown keys are dropped, invalid
 * values are dropped, nothing free-text ever survives. `null` when nothing
 * usable is left.
 */
export function parseCheffyProfilePayload(raw: unknown): CheffyProfilePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: CheffyProfilePayload = {};
  const servings = sanitizeHouseholdServings(src.householdServings);
  if (servings !== undefined) out.householdServings = servings;
  const minutes = sanitizeWeeknightMinutes(src.weeknightMaxMinutes);
  if (minutes !== undefined) out.weeknightMaxMinutes = minutes;
  if (src.pantryFirst === true) out.pantryFirst = true;
  const goal = sanitizeDietaryGoal(src.dietaryGoal);
  if (goal) out.dietaryGoal = goal;
  return Object.keys(out).length ? out : null;
}

/** One system note, built only from validated numbers and a boolean. */
export function cheffyProfileSystemNote(p: CheffyProfilePayload): string {
  const lines = [
    "The cook chose to share these saved cooking preferences. Treat them as defaults. Anything the cook says in this conversation wins over them. Don't list them back unless it helps."
  ];
  if (p.householdServings !== undefined) {
    lines.push(
      `- Household: size recipes for ${p.householdServings} ${p.householdServings === 1 ? 'serving' : 'servings'}.`
    );
  }
  if (p.weeknightMaxMinutes !== undefined) {
    lines.push(
      `- Weeknight dinners: keep total time to about ${p.weeknightMaxMinutes} minutes or less.`
    );
  }
  if (p.pantryFirst) {
    lines.push(
      "- Pantry first: favor recipes built on common staples the cook probably already has, and keep extra shopping short. You have not been told what is in their pantry, so don't claim to know."
    );
  }
  if (p.dietaryGoal?.id === 'keto') {
    lines.push(
      p.dietaryGoal.maxCarbsPerServing !== undefined
        ? `- Dietary goal: keto-friendly (low-carb) recipes, aiming for ${p.dietaryGoal.carbLimitAtMost ? 'at most' : 'under'} about ${p.dietaryGoal.maxCarbsPerServing} g total carbs per serving. Any carb figures you give are rough estimates; don't present them as exact or make medical claims.`
        : "- Dietary goal: keto-friendly (low-carb) recipes. Any carb figures you give are rough estimates; don't present them as exact or make medical claims."
    );
  }
  return lines.join('\n');
}

// ── "Remember this" (from the cook's own message only) ───────────

export interface RememberSuggestion {
  field: KitchenProfileField;
  value: number | true | DietaryGoal;
}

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

function toNumber(token: string): number | undefined {
  const t = token.toLowerCase();
  if (/^\d+$/.test(t)) return Number(t);
  return WORD_NUMBERS[t];
}

const NUM = '(\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const REMEMBER_TIME = [
  new RegExp(
    `\\bweeknight(?:s| dinners?| meals?)?\\b[^.!?\\n]{0,40}?\\b(?:under|within|less than|no more than|at most|max(?:imum)?|in)\\s+(\\d{1,3})\\s*(?:min|mins|minutes)\\b`,
    'i'
  ),
  new RegExp(
    `\\b(?:under|within|less than|no more than|at most|max(?:imum)?|in)\\s+(\\d{1,3})\\s*(?:min|mins|minutes)\\b[^.!?\\n]{0,30}?\\bweeknights?\\b`,
    'i'
  )
];
const REMEMBER_SERVINGS = [
  new RegExp(`\\b(?:we(?:'re| are) a (?:family|household) of|household of|family of)\\s+${NUM}\\b`, 'i'),
  new RegExp(`\\b(?:i|we) (?:usually |always |normally )?cook for\\s+${NUM}\\b`, 'i'),
  new RegExp(`\\bthere (?:are|is) ${NUM} of us\\b`, 'i'),
  new RegExp(
    `\\b(?:from now on|going forward|always|usually)\\b[^.!?\\n]{0,30}?\\bfor\\s+${NUM}\\s+(?:people|of us|servings)\\b`,
    'i'
  )
];
const REMEMBER_PANTRY =
  /\b(?:i|we) (?:like|prefer|want) (?:to )?(?:use|cook with|cooking with|using) (?:what(?:'s| is| i| we)?|ingredients) (?:i |we )?(?:already )?(?:have|in (?:my|our|the) pantry)\b|\bpantry[- ]first\b|\b(?:use|cook from) (?:my|our) pantry (?:first|when (?:i|we) can)\b/i;

// Dietary goal: offered only when the cook explicitly asks Cheffy to
// remember or save it ("remember that I'm keto", "save low-carb as my
// goal"). Saying "keto dinners this week" or "I eat keto" is not an ask.
const DIET_WORD = '(?:keto(?:[- ]friendly)?|low[- ]?carb)';
const REMEMBER_DIET = [
  new RegExp(
    `\\b(?:remember|save|note|keep in mind|don'?t forget)\\b[^.!?\\n]{0,60}?\\b${DIET_WORD}\\b`,
    'i'
  ),
  new RegExp(
    `\\b${DIET_WORD}\\b[^.!?\\n]{0,60}?\\b(?:remember (?:that|this|it)|save (?:that|this|it)|keep (?:that|this|it) in mind)\\b`,
    'i'
  )
];
const NOT_REMEMBER = /\b(?:don'?t|do not|never|no need to|stop)\s+(?:remember|save|note|keep)\b/i;
/** Any carb number; `parseCarbLimitPhrase` reads the value and its operator. */
const CARB_LIMIT_IN_CLAUSE = /\d{1,3}\s*(?:g|grams?)\b[^.!?\n]{0,20}?\bcarbs?\b/i;
const NET_CARBS = /\bnet[- ]carbs?\b/i;

/**
 * The goal the cook explicitly asked to remember in this clause, or
 * undefined. A total-carb limit in the same clause is included; net carbs
 * are not supported, so a net-carb number is left out (the card says so).
 * A limit outside the supported range means nothing is offered.
 */
export function detectDietaryGoalRemember(clause: string): DietaryGoal | undefined {
  if (!clause || NOT_REMEMBER.test(clause)) return undefined;
  if (!REMEMBER_DIET.some((re) => re.test(clause))) return undefined;
  if (NET_CARBS.test(clause)) return { id: 'keto' };
  if (!CARB_LIMIT_IN_CLAUSE.test(clause)) return { id: 'keto' };
  const limit = parseCarbLimitPhrase(clause);
  if (!limit) return undefined;
  const goal: DietaryGoal = { id: 'keto', maxCarbsPerServing: limit.grams };
  if (limit.atMost) goal.carbLimitAtMost = true;
  return goal;
}

/** True when the cook's message mentions net carbs (not supported: total carbs only). */
export function mentionsNetCarbs(text: string): boolean {
  return NET_CARBS.test(text || '');
}

// One-time vs lasting. "Dinner for 6 tonight" is a one-time request: it
// wins for this chat and is never offered for saving. A lasting statement
// ("we usually cook for 4", "from now on keep weeknight dinners under 30
// minutes") can be offered. A one-time marker wins unless the cook also
// says it's a standing habit.
const ONE_TIME_MARKER =
  /\b(?:tonight|today|tomorrow|this (?:time|once|week|weekend|evening|morning|one time|party|occasion)|just (?:this once|for tonight|for today|for now)|for now|for this (?:party|dinner|meal|occasion|recipe)|next (?:week|weekend))\b/i;
const LASTING_MARKER =
  /\b(?:always|usually|normally|generally|typically|from now on|going forward|in general|most nights|every (?:night|day|week|weeknight|weekday)|(?:family|household) of)\b/i;

export type PreferenceStatementKind = 'lasting' | 'one-time';

/** `one-time` when the message reads as a request for this occasion only. */
export function preferenceStatementKind(text: string): PreferenceStatementKind {
  return ONE_TIME_MARKER.test(text || '') && !LASTING_MARKER.test(text || '') ? 'one-time' : 'lasting';
}

/**
 * Split a message into clauses: sentences, semicolons, new lines, and
 * "but". Commas stay inside a clause, so "Just for tonight, keep weeknight
 * dinners under 15 minutes" is one (one-time) clause.
 */
export function preferenceClauses(text: string): string[] {
  return (text || '')
    .split(/[.!?;\n]+|\bbut\b/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * At most one suggestion per supported field, read from what the cook
 * typed. Values outside the profile's bounds are not suggested. Each value
 * is judged by its own clause: "We usually cook for 4. Just for tonight,
 * keep dinners under 15 minutes" offers the household size, not the
 * one-time time limit.
 */
export function detectRememberSuggestions(prompt: string): RememberSuggestion[] {
  const lasting = preferenceClauses(prompt).filter(
    (c) => preferenceStatementKind(c) === 'lasting'
  );
  const out: RememberSuggestion[] = [];
  const first = <T>(read: (clause: string) => T | undefined): T | undefined => {
    for (const clause of lasting) {
      const v = read(clause);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const minutes = first((clause) => {
    for (const re of REMEMBER_TIME) {
      const m = clause.match(re);
      const v = m ? sanitizeWeeknightMinutes(Number(m[1])) : undefined;
      if (v !== undefined) return v;
    }
    return undefined;
  });
  if (minutes !== undefined) out.push({ field: 'weeknightMaxMinutes', value: minutes });
  const servings = first((clause) => {
    for (const re of REMEMBER_SERVINGS) {
      const m = clause.match(re);
      const v = m ? sanitizeHouseholdServings(toNumber(m[1])) : undefined;
      if (v !== undefined) return v;
    }
    return undefined;
  });
  if (servings !== undefined) out.push({ field: 'householdServings', value: servings });
  if (first((clause) => (REMEMBER_PANTRY.test(clause) ? true : undefined))) {
    out.push({ field: 'pantryFirst', value: true });
  }
  const goal = first(detectDietaryGoalRemember);
  if (goal) out.push({ field: 'dietaryGoal', value: goal });
  return out;
}

/** Suggestions that would change the saved profile (new or different value). */
export function pendingRememberSuggestions(
  profile: KitchenProfile,
  suggestions: RememberSuggestion[]
): Array<RememberSuggestion & { current?: KitchenProfile[KitchenProfileField] }> {
  return suggestions
    .filter((s) => !sameKitchenProfileValue(profile[s.field], s.value))
    .map((s) => ({ ...s, current: profile[s.field] }));
}
