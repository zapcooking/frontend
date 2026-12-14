/**
 * Behavioral suggestion (prototype): "Save a weeknight dinner time limit?"
 *
 * The only signal is the cook's own deliberate picks: a recipe the cook
 * chose with the planner's recipe picker for a Monday–Friday dinner slot.
 * Plans Cheffy generated are never counted, and neither is anything Cheffy
 * merely suggested in chat.
 *
 * What's kept, per account on this device, is the minimum needed to make
 * and explain the suggestion: for each weeknight dinner slot, the week/day
 * key, the recipe's total minutes and the day it was picked. No recipe
 * names, coordinates or chat text. At most `MAX_PICKS` entries, none older
 * than `WINDOW_DAYS`. Nothing is saved to the profile unless the cook
 * accepts; a dismissal stops the suggestion until "Forget everything".
 */

import {
  kitchenProfileStorageKey,
  localDay,
  sanitizeWeeknightMinutes,
  type KitchenProfile,
  type ProfileStorage
} from './profile';

export const SIGNALS_SCHEMA_VERSION = 1;
const SIGNALS_PREFIX = 'zc.kitchenProfile.signals.v1:';

/** A dinner at or under this many total minutes counts as quick. */
export const QUICK_DINNER_MAX_MINUTES = 40;
/** Quick weeknight dinner picks needed before suggesting. */
export const MIN_QUICK_PICKS = 3;
/** Share of timed weeknight dinner picks that must be quick. */
export const MIN_QUICK_SHARE = 0.75;
export const WINDOW_DAYS = 45;
export const MAX_PICKS = 20;

const WEEKNIGHTS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;
const SLOT_KEY = /^\d{4}-W\d{2}:(mon|tue|wed|thu|fri)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface WeeknightDinnerPick {
  /** `<weekId>:<day>`, e.g. `2026-W51:tue`. One entry per slot: re-picking replaces it. */
  slot: string;
  /** Total prep + cook minutes of the picked recipe. */
  minutes: number;
  /** Local day of the pick, YYYY-MM-DD. */
  on: string;
}

export interface KitchenSignals {
  picks: WeeknightDinnerPick[];
  /** Day the cook dismissed the weeknight-limit suggestion. */
  dismissedWeeknightLimit?: string;
}

export function emptySignals(): KitchenSignals {
  return { picks: [] };
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

export function sanitizeSignals(raw: unknown, today: string = localDay()): KitchenSignals {
  const out = emptySignals();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  if (Array.isArray(src.picks)) {
    const bySlot = new Map<string, WeeknightDinnerPick>();
    for (const p of src.picks as Array<Record<string, unknown>>) {
      if (!p || typeof p !== 'object') continue;
      const { slot, minutes, on } = p;
      if (typeof slot !== 'string' || !SLOT_KEY.test(slot)) continue;
      if (typeof on !== 'string' || !DAY.test(on)) continue;
      const age = daysBetween(on, today);
      if (age < 0 || age > WINDOW_DAYS) continue;
      if (typeof minutes !== 'number' || !Number.isFinite(minutes)) continue;
      const m = Math.round(minutes);
      if (m < 1 || m > 24 * 60) continue;
      bySlot.set(slot, { slot, minutes: m, on });
    }
    out.picks = [...bySlot.values()].sort((a, b) => a.on.localeCompare(b.on)).slice(-MAX_PICKS);
  }
  if (typeof src.dismissedWeeknightLimit === 'string' && DAY.test(src.dismissedWeeknightLimit)) {
    out.dismissedWeeknightLimit = src.dismissedWeeknightLimit;
  }
  return out;
}

/** True for a Monday–Friday dinner slot. */
export function isWeeknightDinnerSlot(day: string, slot: string): boolean {
  return slot === 'dinner' && (WEEKNIGHTS as readonly string[]).includes(day);
}

/**
 * Remove the pick kept for one slot (the cook cleared it, wrote a note
 * there, or replaced the recipe with one whose time is unknown). Returns
 * the same object when there was nothing to remove.
 */
export function withdrawWeeknightDinnerPick(
  signals: KitchenSignals,
  at: { weekId: string; day: string },
  today: string = localDay()
): KitchenSignals {
  const slot = `${at.weekId}:${at.day}`;
  if (!signals.picks.some((p) => p.slot === slot)) return signals;
  return sanitizeSignals({ ...signals, picks: signals.picks.filter((p) => p.slot !== slot) }, today);
}

/**
 * Add one deliberate pick. Non-weeknight-dinner slots are ignored (signals
 * returned unchanged). A pick for a slot that already has one replaces it,
 * so swapping recipes back and forth doesn't inflate the count; replacing
 * it with a recipe whose time is unknown removes the old pick without
 * recording a new one.
 */
export function recordWeeknightDinnerPick(
  signals: KitchenSignals,
  pick: { weekId: string; day: string; slot: string; minutes: number | null | undefined },
  today: string = localDay()
): KitchenSignals {
  if (!isWeeknightDinnerSlot(pick.day, pick.slot)) return signals;
  const slot = `${pick.weekId}:${pick.day}`;
  if (!SLOT_KEY.test(slot)) return signals;
  if (pick.minutes == null || !Number.isFinite(pick.minutes) || pick.minutes <= 0) {
    return withdrawWeeknightDinnerPick(signals, pick, today);
  }
  return sanitizeSignals(
    {
      ...signals,
      picks: [
        ...signals.picks.filter((p) => p.slot !== slot),
        { slot, minutes: Math.round(pick.minutes), on: today }
      ]
    },
    today
  );
}

export interface WeeknightLimitSuggestion {
  /** The limit that would be saved: the slowest quick pick, rounded up to 5 minutes. */
  minutes: number;
  quickPicks: number;
  totalPicks: number;
  fastest: number;
  slowest: number;
  windowDays: number;
}

/**
 * A suggestion only when: no weeknight limit is saved, the cook hasn't
 * dismissed it, there are at least `MIN_QUICK_PICKS` quick weeknight dinner
 * picks, and quick picks are at least `MIN_QUICK_SHARE` of the timed ones.
 */
export function weeknightLimitSuggestion(
  profile: KitchenProfile,
  signals: KitchenSignals
): WeeknightLimitSuggestion | null {
  if (profile.weeknightMaxMinutes !== undefined) return null;
  if (signals.dismissedWeeknightLimit) return null;
  const quick = signals.picks.filter((p) => p.minutes <= QUICK_DINNER_MAX_MINUTES);
  if (quick.length < MIN_QUICK_PICKS) return null;
  if (quick.length / signals.picks.length < MIN_QUICK_SHARE) return null;
  const fastest = Math.min(...quick.map((p) => p.minutes));
  const slowest = Math.max(...quick.map((p) => p.minutes));
  const minutes = sanitizeWeeknightMinutes(Math.ceil(slowest / 5) * 5);
  if (minutes === undefined) return null;
  return {
    minutes,
    quickPicks: quick.length,
    totalPicks: signals.picks.length,
    fastest,
    slowest,
    windowDays: WINDOW_DAYS
  };
}

/** Plain-language reason shown with the suggestion. */
export function weeknightSuggestionReason(s: WeeknightLimitSuggestion): string {
  const range = s.fastest === s.slowest ? `${s.slowest} minutes` : `${s.fastest}–${s.slowest} minutes`;
  const of = s.quickPicks === s.totalPicks ? '' : ` (of ${s.totalPicks})`;
  return `You picked ${s.quickPicks}${of} weeknight dinners that take ${range} for your meal plans in the last ${s.windowDays} days.`;
}

// ── Storage ──────────────────────────────────────────────────────

export function kitchenSignalsStorageKey(pubkey: string | null | undefined): string | null {
  const key = kitchenProfileStorageKey(pubkey);
  return key ? SIGNALS_PREFIX + key.slice(key.indexOf(':') + 1) : null;
}

export function readKitchenSignals(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined,
  today: string = localDay()
): KitchenSignals {
  const key = kitchenSignalsStorageKey(pubkey);
  if (!storage || !key) return emptySignals();
  try {
    const raw = storage.getItem(key);
    if (!raw) return emptySignals();
    const parsed = JSON.parse(raw) as { v?: unknown };
    if (parsed?.v !== SIGNALS_SCHEMA_VERSION) return emptySignals();
    return sanitizeSignals(parsed, today);
  } catch {
    return emptySignals();
  }
}

/**
 * Read, and write back if anything expired or was invalid, so picks older
 * than the window are deleted from the device, not just hidden. An entry
 * left empty is removed.
 */
export function readAndPruneKitchenSignals(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined,
  today: string = localDay()
): KitchenSignals {
  const signals = readKitchenSignals(storage, pubkey, today);
  const key = kitchenSignalsStorageKey(pubkey);
  if (!storage || !key) return signals;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return signals;
    const clean = JSON.stringify({ v: SIGNALS_SCHEMA_VERSION, ...signals });
    if (raw !== clean) writeKitchenSignals(storage, pubkey, signals, today);
  } catch {
    // storage unavailable: nothing to prune
  }
  return signals;
}

/** Empty signals remove the entry. Returns false on failure. */
export function writeKitchenSignals(
  storage: ProfileStorage | null | undefined,
  pubkey: string | null | undefined,
  signals: KitchenSignals,
  today: string = localDay()
): boolean {
  const key = kitchenSignalsStorageKey(pubkey);
  if (!storage || !key) return false;
  const clean = sanitizeSignals(signals, today);
  try {
    if (!clean.picks.length && !clean.dismissedWeeknightLimit) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ v: SIGNALS_SCHEMA_VERSION, ...clean }));
    return true;
  } catch {
    return false;
  }
}
