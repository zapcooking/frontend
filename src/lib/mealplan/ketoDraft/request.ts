/**
 * "Keto-friendly dinners this week" from Cheffy → a one-week planner draft.
 *
 * Pure: reads the cook's own message (never model output) and the saved
 * kitchen profile, and works out the settings for one draft. Anything the
 * message states (servings, time, a total-carb limit) applies to this
 * draft only and is never written back to the profile. Saved values fill
 * in what the message leaves out.
 *
 * Total carbs only. A net-carb number is not used as a limit (Nourish
 * doesn't estimate fiber or net carbs); the draft says so instead.
 */

import {
  carbLimitWords,
  parseCarbLimitPhrase,
  sanitizeHouseholdServings,
  sanitizeWeeknightMinutes,
  type KitchenProfile
} from '$lib/kitchenProfile/profile';
import { DAY_KEYS, type MealPlanDayKey } from '../schema';
import { nextWeekId, weekIdForDate } from '../week';

/** What the cook asked for in one message. Values are one-time overrides. */
export interface KetoDinnerAsk {
  week: 'this' | 'next';
  servings?: number;
  maxMinutes?: number;
  /** Strict limit on total carbs per serving, grams. */
  carbLimit?: number;
  /** "at most N g" (≤). Absent: "under N g" (<). */
  carbLimitAtMost?: true;
  /** The message gave a net-carb number, which isn't supported (not used as a limit). */
  netCarbsMentioned: boolean;
}

const KETO = /\b(?:keto(?:[- ]friendly)?|ketogenic|low[- ]?carb)\b/i;
const NOT_KETO = /\b(?:not|non|no)[- ]keto\b|\bnot low[- ]?carb\b/i;
const DINNERS = /\b(?:dinners?|suppers?|weeknight (?:meals?|dinners?)|weeknights)\b/i;
const THIS_WEEK =
  /\b(?:this week|for the week|this coming week|the week ahead|weeknights?|mon(?:day)?\s*(?:-|–|to|through|thru)\s*fri(?:day)?)\b/i;
const NEXT_WEEK = /\bnext week\b/i;

const WORDS: Record<string, number> = {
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
const NUM = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const NOT_TIME = '(?!\\s*(?:min|mins|minutes?|hours?|hrs?|h|g|grams?)\\b)';
const SERVINGS = [
  new RegExp(`\\b(?:for|serves?|serving|feeds?|feeding)\\s+(?:about\\s+|around\\s+)?${NUM}\\b${NOT_TIME}`, 'i'),
  new RegExp(`\\b${NUM}\\s+(?:people|persons|servings|portions|of us|adults)\\b`, 'i')
];
const MINUTES =
  /\b(?:under|within|in|less than|no more than|at most|max(?:imum)?|up to)\s+(\d{1,3})\s*(?:min|mins|minutes)\b|\b(\d{1,3})[- ]minute\b/i;
const HOUR = /\b(?:under|within|in|less than|no more than|at most|up to)\s+(?:an|one) hour\b/i;
const HALF_HOUR = /\b(?:under|within|in|less than|no more than|at most|up to)\s+half an hour\b/i;
const NET_CARBS = /\bnet[- ]?carbs?\b/i;

function toNumber(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const t = token.toLowerCase();
  return /^\d+$/.test(t) ? Number(t) : WORDS[t];
}

/**
 * The ask, or null when the message isn't a request for keto-friendly
 * dinners for a week. Needs all three: keto/low-carb, dinners, and a week
 * ("this week", "next week", "weeknights", "Mon–Fri").
 */
export function parseKetoDinnerRequest(message: string): KetoDinnerAsk | null {
  const text = (message || '').trim();
  if (!text || text.length > 600) return null;
  if (!KETO.test(text) || NOT_KETO.test(text) || !DINNERS.test(text)) return null;
  const next = NEXT_WEEK.test(text);
  if (!next && !THIS_WEEK.test(text)) return null;

  const ask: KetoDinnerAsk = { week: next ? 'next' : 'this', netCarbsMentioned: NET_CARBS.test(text) };

  for (const re of SERVINGS) {
    const v = sanitizeHouseholdServings(toNumber(text.match(re)?.[1]));
    if (v !== undefined) {
      ask.servings = v;
      break;
    }
  }

  const m = text.match(MINUTES);
  const minutes = m
    ? sanitizeWeeknightMinutes(Number(m[1] ?? m[2]))
    : HALF_HOUR.test(text)
      ? 30
      : HOUR.test(text)
        ? 60
        : undefined;
  if (minutes !== undefined) ask.maxMinutes = minutes;

  // A carb number is a total-carb limit only when the message isn't about net carbs.
  if (!ask.netCarbsMentioned) {
    const limit = parseCarbLimitPhrase(text);
    if (limit) {
      ask.carbLimit = limit.grams;
      if (limit.atMost) ask.carbLimitAtMost = true;
    }
  }
  return ask;
}

export type DraftValueSource = 'request' | 'saved';

export interface DraftValue {
  value: number;
  /** `request`: this draft only. `saved`: from cooking preferences. */
  from: DraftValueSource;
}

/** The carb limit with its operator: "under" is <, "at most" is ≤. */
export interface CarbLimitValue extends DraftValue {
  atMost: boolean;
}

export interface KetoDraftSettings {
  weekId: string;
  /** Weekdays to draft (Monday–Friday that haven't passed). */
  days: MealPlanDayKey[];
  /** Weekdays of this week that already passed: left as they are. */
  pastDays: MealPlanDayKey[];
  /** Asked for "this week" on a weekend: the draft is for the coming week. */
  rolledToNextWeek: boolean;
  servings: DraftValue | null;
  maxMinutes: DraftValue | null;
  carbLimit: CarbLimitValue | null;
  netCarbsMentioned: boolean;
}

const WEEKDAYS: readonly MealPlanDayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri'];

function dayKeyOf(date: Date): MealPlanDayKey {
  return DAY_KEYS[(date.getDay() + 6) % 7];
}

function pick(request: number | undefined, saved: number | undefined): DraftValue | null {
  if (request !== undefined) return { value: request, from: 'request' };
  if (saved !== undefined) return { value: saved, from: 'saved' };
  return null;
}

function pickCarbLimit(ask: KetoDinnerAsk, profile: KitchenProfile | null | undefined): CarbLimitValue | null {
  if (ask.carbLimit !== undefined) return { value: ask.carbLimit, from: 'request', atMost: ask.carbLimitAtMost === true };
  const goal = profile?.dietaryGoal;
  if (goal?.maxCarbsPerServing !== undefined) {
    return { value: goal.maxCarbsPerServing, from: 'saved', atMost: goal.carbLimitAtMost === true };
  }
  return null;
}

/**
 * Settings for the draft: the message wins, saved preferences fill the
 * rest. The saved weeknight limit applies because every drafted slot is a
 * Monday–Friday dinner. Nothing here writes to the profile.
 */
export function resolveKetoDraftSettings(
  ask: KetoDinnerAsk,
  profile: KitchenProfile | null | undefined,
  now: Date = new Date()
): KetoDraftSettings {
  const today = dayKeyOf(now);
  const thisWeek = weekIdForDate(now);
  const weekend = today === 'sat' || today === 'sun';
  const rolledToNextWeek = ask.week === 'this' && weekend;
  const useNext = ask.week === 'next' || rolledToNextWeek;
  const weekId = useNext ? nextWeekId(thisWeek) : thisWeek;

  let days = [...WEEKDAYS];
  let pastDays: MealPlanDayKey[] = [];
  if (!useNext) {
    const todayIndex = WEEKDAYS.indexOf(today);
    pastDays = WEEKDAYS.slice(0, Math.max(0, todayIndex));
    days = WEEKDAYS.slice(Math.max(0, todayIndex));
  }

  return {
    weekId,
    days,
    pastDays,
    rolledToNextWeek,
    servings: pick(ask.servings, profile?.householdServings),
    maxMinutes: pick(ask.maxMinutes, profile?.weeknightMaxMinutes),
    carbLimit: pickCarbLimit(ask, profile),
    netCarbsMentioned: ask.netCarbsMentioned
  };
}

/** One line per value for the Cheffy card and the planner form. */
export function describeDraftValue(
  label: 'servings' | 'maxMinutes' | 'carbLimit',
  v: DraftValue | null,
  saved?: number
): string | null {
  if (!v) return null;
  const text =
    label === 'servings'
      ? `${v.value} ${v.value === 1 ? 'serving' : 'servings'}`
      : label === 'maxMinutes'
        ? `under ${v.value} minutes`
        : `${carbLimitWords({ grams: v.value, atMost: (v as CarbLimitValue).atMost === true })} total carbs per serving`;
  if (v.from === 'saved') return `${text} (from your preferences)`;
  return saved !== undefined && saved !== v.value
    ? `${text} (this week only; your saved value ${label === 'servings' ? saved : label === 'maxMinutes' ? `${saved} min` : `${saved} g`} stays)`
    : `${text} (this week only)`;
}
