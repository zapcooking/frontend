/**
 * Puts the cook's changes on top of a newer version of a week, saved somewhere
 * else. Android has the same rules, in `PlanCombine.kt`.
 *
 * A week is compared one meal and one note at a time. The cook's changes are the
 * difference between `base`, the version they started from, and `mine`. Where only
 * one side changed something, that change is kept. Where both did, differently, the
 * cook has to choose. It always builds on the newer version, so whatever that holds
 * that isn't compared here is kept.
 */
import {
  DAY_KEYS,
  SLOT_KEYS,
  type MealPlan,
  type MealPlanDayKey,
  type MealSlotKey
} from './schema';

/** One meal, or the notes of a day (no `slot`) or of the week (no `day` either). */
export interface Spot {
  day?: MealPlanDayKey;
  slot?: MealSlotKey;
}

export interface CombinedPlan {
  /** Both sides' changes, with the cook's own in each of `conflicts`. */
  mine: MealPlan;
  /** Both sides' changes, with the newer version's in each of `conflicts`. */
  newer: MealPlan;
  /** Changed on both sides, differently. In the order they're shown. */
  conflicts: Spot[];
  /** Whether `mine` and `newer` hold anything the newer version doesn't, and so have to be saved. */
  mineChanged: boolean;
  newerChanged: boolean;
}

/** A field of the week (no `day`) or of a day, or a meal (no `field`). */
interface Part extends Spot {
  field?: string;
  value: unknown;
}

/** Every save sets these itself. */
const OWN_FIELDS = ['schemaVersion', 'week', 'days', 'createdAt', 'updatedAt'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNothing = (value: unknown) =>
  value === undefined || value === null || (typeof value === 'string' && !value.trim());

/** Each meal, note and unknown field of a week, by where it is. */
function partsOf(plan: MealPlan): Map<string, Part> {
  const parts = new Map<string, Part>();
  const add = (part: Part) => {
    if (!isNothing(part.value)) parts.set([part.day, part.slot, part.field].join('|'), part);
  };
  for (const [field, value] of Object.entries(plan)) {
    if (!OWN_FIELDS.includes(field)) add({ field, value });
  }
  for (const day of DAY_KEYS) {
    const { slots, ...fields } = plan.days[day] ?? {};
    for (const [field, value] of Object.entries(fields)) add({ day, field, value });
    for (const slot of SLOT_KEYS) add({ day, slot, value: slots?.[slot] });
  }
  return parts;
}

/** The same text, whatever order its fields are in. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join()}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? '';
  const fields = Object.keys(value).filter((key) => value[key] !== undefined);
  return `{${fields
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
    .join()}}`;
}

/** What the cook would call the same. A recipe is its address: the title is only a copy of its name. */
function comparable(value: unknown): string {
  if (typeof value === 'string') return stable(value.trim());
  if (!isRecord(value)) return stable(value);
  const { title, ...rest } = value;
  if (value.type === 'recipe') return stable(rest);
  if (value.type === 'text') return stable({ ...value, text: String(value.text).trim() });
  return stable(value);
}

function withParts(plan: MealPlan, parts: readonly Part[]): MealPlan {
  const next: MealPlan = { ...plan, days: { ...plan.days } };
  const put = (on: Record<string, unknown>, key: string, value: unknown) => {
    if (value === undefined) delete on[key];
    else on[key] = value;
  };
  for (const { day, slot, field, value } of parts) {
    if (!day) {
      put(next, field!, value);
      continue;
    }
    const changed = { ...next.days[day] };
    next.days[day] = changed;
    if (field) {
      put(changed, field, value);
      continue;
    }
    changed.slots = { ...changed.slots };
    put(changed.slots, slot!, value);
    if (!Object.keys(changed.slots).length) delete changed.slots;
  }
  return next;
}

/** By day, a day's notes after its meals, and the week's notes last. */
function order({ day, slot }: Spot): number {
  if (!day) return Infinity;
  const within = slot ? SLOT_KEYS.indexOf(slot) : SLOT_KEYS.length;
  return DAY_KEYS.indexOf(day) * (SLOT_KEYS.length + 1) + within;
}

/**
 * `sent`: saves from here that no relay confirmed. One can reach a relay anyway,
 * so what it held there isn't somebody else's change.
 */
export function combinePlans(
  base: MealPlan,
  mine: MealPlan,
  newer: MealPlan,
  sent: readonly MealPlan[] = []
): CombinedPlan {
  const [was, here, there] = [base, mine, newer].map(partsOf);
  const before = sent.map(partsOf);
  const same = (a: Part | undefined, b: Part | undefined) =>
    comparable(a?.value) === comparable(b?.value);

  const apply: Part[] = [];
  const both: Part[] = [];
  const all = new Map([was, ...before, here].flatMap((parts) => [...parts]));
  for (const [key, { day, slot, field }] of all) {
    const [b, m, t] = [was.get(key), here.get(key), there.get(key)];
    if (same(m, t)) continue;
    const changedThere = !same(t, b);
    const isOurs = changedThere && before.some((parts) => same(parts.get(key), t));
    // The same as at the start, but a save in between said otherwise: changed back.
    if (same(m, b) && !isOurs) continue;
    const part = { day, slot, field, value: m?.value };
    if (!changedThere || isOurs) apply.push(part);
    // Nobody can be asked about a field this app doesn't know, and nobody changed it here.
    else if (!field || field === 'notes') both.push(part);
  }
  return {
    mine: withParts(newer, [...apply, ...both]),
    newer: withParts(newer, apply),
    conflicts: both.map(({ day, slot }) => ({ day, slot })).sort((a, b) => order(a) - order(b)),
    mineChanged: apply.length + both.length > 0,
    newerChanged: apply.length > 0
  };
}
