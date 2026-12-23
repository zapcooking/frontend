/** A week's unsent changes, as they're kept in this browser. */
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { ListVersion } from '$lib/grocery/deleteStopped';
import { validateMealPlanPayload, type MealPlan } from './schema';
import { isValidWeekId } from './week';

/** What's needed to carry on saving a week as if the page had never closed. */
export interface KeptWeek {
  /** The cook's version. */
  plan: MealPlan;
  /** The version it was changed from, if there was one, and that version's date and id. */
  base: MealPlan | null;
  have: ListVersion;
  /** Saves that were sent, but that no relay confirmed. */
  sent: { version: ListVersion; plan: MealPlan }[];
  /** `plan`, already signed, and when (ms). */
  signed: { event: NostrEvent; at: number } | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isVersion = (value: unknown): value is ListVersion =>
  isRecord(value) && Number.isFinite(value.at) && typeof value.id === 'string';

/** Null when it isn't one, so it counts as a copy that couldn't be opened. */
export function parseKeptWeek(weekId: string, value: unknown): KeptWeek | null {
  if (!isValidWeekId(weekId) || !isRecord(value) || !isVersion(value.have)) return null;
  const planFrom = (raw: unknown) => {
    const found = validateMealPlanPayload(raw, weekId);
    return found && !found.readOnly ? found.plan : null;
  };
  const plan = planFrom(value.plan);
  const base = value.base === null ? null : planFrom(value.base);
  if (!plan || (value.base !== null && !base) || !Array.isArray(value.sent)) return null;
  const sent: KeptWeek['sent'] = [];
  for (const save of value.sent) {
    if (!isRecord(save) || !isVersion(save.version)) return null;
    const held = planFrom(save.plan);
    if (!held) return null;
    sent.push({ version: save.version, plan: held });
  }
  const { signed } = value;
  const isSigned = isRecord(signed) && isRecord(signed.event) && Number.isFinite(signed.at);
  return {
    plan,
    base,
    have: value.have,
    sent,
    signed: isSigned ? (signed as unknown as KeptWeek['signed']) : null
  };
}
