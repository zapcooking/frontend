/**
 * Reads a "what can I make" request on the device, for Find a dinner and
 * for typed questions about past favorites. Pure: no AI, no network. It
 * only understands servings, time and meal; the result says so.
 */
import { sanitizeHouseholdServings, type KitchenProfile } from '$lib/kitchenProfile/profile';

export type KeeperMeal = 'breakfast' | 'lunch' | 'dinner' | 'snack';
export type LimitSource = 'request' | 'saved' | 'quick';

export interface KeeperRequest {
  /** Null when the request doesn't name a meal. */
  meal: KeeperMeal | null;
  maxMinutes: { value: number; from: LimitSource } | null;
  servings: { value: number; from: 'request' | 'saved' } | null;
}

/** "Quick" without a number. A shorter saved weeknight limit wins. */
export const QUICK_MINUTES = 30;
const MAX_REQUEST_CHARS = 600;

// ── A typed request for past favorites ──

const LIKED = '(?:liked|loved|enjoyed|like|love|enjoy)';
const WHO = '(?:we|i|you|they|everyone|everybody|(?:my|our|the) (?:family|kids))';
const FOOD =
  '(?:dinners?|suppers?|lunch(?:es)?|breakfasts?|brunch(?:es)?|meals?|recipes?|dish(?:es)?|snacks?|something|anything|one|ones|things?|favou?rites?)';
const PAST_FAVORITE = [
  // "a quick dinner we liked", "something that the kids really loved"
  new RegExp(
    `\\b${FOOD}\\s+(?:that\\s+|which\\s+)?${WHO}\\s+(?:all\\s+|both\\s+|really\\s+)*(?:liked|loved|enjoyed)\\b`,
    'i'
  ),
  // "what did we like", "which dinners did we love"
  new RegExp(`\\b(?:what|which)\\b[^.?!]*\\bdid ${WHO}\\s+(?:all\\s+|really\\s+)*${LIKED}\\b`, 'i'),
  // "my keepers", "one of our saved keepers"
  /\b(?:my|our)\s+(?:saved\s+)?keepers?\b/i,
  // "something to make again", "what should we make again", "a dinner we'd make again"
  new RegExp(
    `\\b(?:${FOOD}|(?:what|which)\\b[^.?!]*)\\s+(?:that\\s+)?(?:to|worth|(?:should|could|can|would) (?:we|i)|(?:we|i)(?:'d|’d| would| said we'd| said i'd| want to| marked))\\s+(?:to\\s+)?(?:make|making|cook|cooking)\\s+again\\b`,
    'i'
  ),
  /^\s*(?:(?:show|find|give) me (?:my |our )?)?make again\s*[.?!]*\s*$/i
];
// How-to questions, and "we didn't like it", aren't a request for a favorite.
const HOW_TO =
  /^\s*(?:how|why|when|where|is|are|does|did|can i (?:add|remove|delete|freeze|reheat))\b/i;
const REMOVE = /\b(?:remove|delete|clear|forget|hide)\b/i;
const NEGATED =
  /\b(?:not|never|no longer|didn['’]?t|don['’]?t|wouldn['’]?t|won['’]?t|hated|disliked)\b/i;

/** Does this typed message clearly ask for something the cook marked or liked before? */
export function asksForKeepers(message: string): boolean {
  const text = (message || '').trim();
  if (!text || text.length > MAX_REQUEST_CHARS) return false;
  if (HOW_TO.test(text) || REMOVE.test(text) || NEGATED.test(text)) return false;
  return PAST_FAVORITE.some((re) => re.test(text));
}

// ── Numbers ──

const UNITS: Record<string, number> = {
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
  twelve: 12,
  fifteen: 15
};
const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  ninety: 90
};
const UNIT_WORD = Object.keys(UNITS).join('|');
const TENS_WORD = Object.keys(TENS).join('|');
const NUM = `\\d{1,3}(?:\\.\\d+)?|(?:${TENS_WORD})(?:[- ](?:${UNIT_WORD}))?|${UNIT_WORD}`;

function toNumber(token: string): number {
  const t = token.toLowerCase();
  if (/^\d/.test(t)) return Number(t);
  return t.split(/[- ]/).reduce((sum, w) => sum + (TENS[w] ?? UNITS[w] ?? 0), 0);
}

// ── Servings ──

const NOT_PEOPLE =
  '(?!\\s*(?:-|–|to|or)?\\s*\\d*\\s*(?:min|mins|minutes?|hours?|hrs?|h|days?|nights?|weeks?|g|grams?|courses?)\\b)';
const SERVINGS = [
  new RegExp(
    `\\b(?:for|serves?|serving|feeds?|feeding)\\s+(?:about\\s+|around\\s+|the\\s+)?(${NUM})\\b(?![.\\d])${NOT_PEOPLE}`,
    'i'
  ),
  new RegExp(`\\b(${NUM})\\s+(?:people|persons|servings|portions|of us|adults|guests|kids)\\b`, 'i')
];
const JUST_ME = /\b(?:just|only) (?:for )?(?:me|myself)\b|\bfor (?:me|myself|one person)\b/i;

function requestServings(text: string): number | undefined {
  for (const re of SERVINGS) {
    const m = text.match(re);
    const n = m ? toNumber(m[1]) : NaN;
    if (Number.isInteger(n)) {
      const v = sanitizeHouseholdServings(n);
      if (v !== undefined) return v;
    }
  }
  return JUST_ME.test(text) ? 1 : undefined;
}

// ── Time ──

const AT_LEAST = /\b(?:more than|over|at least|longer than)\s+$/i;

/**
 * The limit the request states, in minutes. With several times ("10 minutes
 * of prep, 30 in total") the shortest is used, so nothing slower than any
 * stated time is offered; the limit used is shown to the cook.
 */
function requestMinutes(text: string): number | undefined {
  const found: number[] = [];
  // Where hour phrases were read, so their minutes aren't read again as a separate limit.
  let rest = text;
  const take = (re: RegExp, minutes: (m: RegExpMatchArray) => number) => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpMatchArray;
      const offset = args[args.length - 2] as number;
      const source = args[args.length - 1] as string;
      if (!AT_LEAST.test(source.slice(0, offset))) found.push(minutes(m));
      return ' ; ';
    });
  };
  take(/\bhalf an hour\b|\bhalf hour\b/gi, () => 30);
  take(/\b(?:an|one|1) hour and a half\b/gi, () => 90);
  take(
    new RegExp(
      `\\b(${NUM}|an)\\s*-?\\s*(?:hours?|hrs?|h)\\b(?:\\s*(?:and\\s+)?(${NUM})\\s*(?:minutes?|mins?|m)\\b)?`,
      'gi'
    ),
    (m) => (/^an$/i.test(m[1]) ? 1 : toNumber(m[1])) * 60 + (m[2] ? toNumber(m[2]) : 0)
  );
  take(new RegExp(`\\b(${NUM})\\s*-?\\s*(?:minutes?|mins?)\\b`, 'gi'), (m) => toNumber(m[1]));
  const valid = found.map(Math.round).filter((n) => n > 0);
  return valid.length ? Math.min(...valid) : undefined;
}

// ── Meal and day ──

const MEALS: Array<[KeeperMeal, RegExp]> = [
  ['breakfast', /\b(?:breakfasts?|brunch(?:es)?)\b/i],
  ['lunch', /\blunch(?:es)?\b/i],
  ['snack', /\bsnacks?\b/i],
  ['dinner', /\b(?:dinners?|suppers?|tonight|weeknights?|this evening)\b/i]
];
/** Courses this doesn't filter by: "a dessert for two" must not be read as a dinner. */
const OTHER_COURSE =
  /\b(?:desserts?|cookies?|cakes?|drinks?|smoothies?|cocktails?|bak(?:e|es|ing))\b/i;
export const namesOtherCourse = (text: string): boolean => OTHER_COURSE.test(text);
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Is the meal for a Monday–Friday? A day named in the request wins over today. */
function isWeekday(text: string, now: Date): boolean {
  if (/\bweeknights?\b/i.test(text)) return true;
  if (/\bweekends?\b/i.test(text)) return false;
  const named = DAYS.findIndex((d) => new RegExp(`\\b${d}s?\\b`, 'i').test(text));
  const day = named >= 0 ? named : (now.getDay() + (/\btomorrow\b/i.test(text) ? 1 : 0)) % 7;
  return day >= 1 && day <= 5;
}

/**
 * What the request asks for. The request wins; saved preferences fill in
 * servings, and the weeknight limit where it applies. Nothing is written back.
 */
export function parseKeeperRequest(
  message: string,
  profile: KitchenProfile,
  opts: { dinnerByDefault?: boolean; now?: Date } = {}
): KeeperRequest {
  const text = (message || '').slice(0, MAX_REQUEST_CHARS);
  const meal =
    MEALS.find(([, re]) => re.test(text))?.[0] ??
    (opts.dinnerByDefault && !OTHER_COURSE.test(text) ? 'dinner' : null);
  const saved = profile.weeknightMaxMinutes;

  let maxMinutes: KeeperRequest['maxMinutes'] = null;
  const stated = requestMinutes(text);
  if (stated !== undefined) maxMinutes = { value: stated, from: 'request' };
  else if (/\b(?:quick|quickly|fast|speedy)\b/i.test(text)) {
    maxMinutes =
      saved && saved < QUICK_MINUTES
        ? { value: saved, from: 'saved' }
        : { value: QUICK_MINUTES, from: 'quick' };
  } else if (saved && meal === 'dinner' && isWeekday(text, opts.now ?? new Date())) {
    maxMinutes = { value: saved, from: 'saved' };
  }

  const asked = requestServings(text);
  const household = profile.householdServings;
  return {
    meal,
    maxMinutes,
    servings:
      asked !== undefined
        ? { value: asked, from: 'request' }
        : household !== undefined
          ? { value: household, from: 'saved' }
          : null
  };
}

/** The limits applied, one phrase each. */
export function describeKeeperRequest(r: KeeperRequest): string[] {
  const out: string[] = [];
  out.push(r.meal ? r.meal.charAt(0).toUpperCase() + r.meal.slice(1) : 'Any meal');
  if (r.maxMinutes) {
    const why = { request: '', saved: ' (your weeknight limit)', quick: ' (“quick”)' }[
      r.maxMinutes.from
    ];
    out.push(`${r.maxMinutes.value} minutes or less${why}`);
  } else out.push('No time limit');
  if (r.servings) {
    const n = r.servings.value;
    out.push(
      `${n} ${n === 1 ? 'serving' : 'servings'}${r.servings.from === 'saved' ? ' (your household)' : ''}`
    );
  }
  return out;
}
