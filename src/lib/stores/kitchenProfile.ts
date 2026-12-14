/**
 * Cooking preferences store: binds `$lib/kitchenProfile/profile` to the
 * signed-in account.
 *
 * - The profile is read synchronously from this device's localStorage
 *   whenever `userPublickey` changes, so after an account switch the store
 *   never holds the previous account's values, not even for one tick.
 * - Signed out → empty. The saved entry stays on the device under the
 *   account's own key (so it is there when that account signs back in);
 *   no other account reads that key.
 * - Flag off (`PUBLIC_KITCHEN_PROFILE_ENABLED` ≠ 'true') → every consumer
 *   reads an empty profile and the beta UI is hidden.
 *
 * Organic memory (beta): each save records how the value was learned
 * (`KitchenProfileMeta`), and the weeknight-limit suggestion keeps a small
 * per-account signal (`$lib/kitchenProfile/signals`). Both are read and
 * cleared together with the profile, on this device only.
 */

import { browser } from '$app/environment';
import { derived, get, writable, type Readable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import {
  clearKitchenProfileField,
  emptyKitchenProfile,
  kitchenProfileStorageKey,
  localDay,
  readKitchenMemory,
  sameKitchenProfileValue,
  setKitchenProfileField,
  writeKitchenProfile,
  type KitchenMemorySource,
  type KitchenProfile,
  type KitchenProfileField,
  type KitchenProfileMeta,
  type ProfileStorage
} from '$lib/kitchenProfile/profile';
import {
  emptySignals,
  readAndPruneKitchenSignals,
  recordWeeknightDinnerPick,
  withdrawWeeknightDinnerPick,
  weeknightLimitSuggestion,
  writeKitchenSignals,
  type KitchenSignals,
  type WeeknightLimitSuggestion
} from '$lib/kitchenProfile/signals';
import {
  buildCheffyProfilePayload,
  cheffyProfileApplicability,
  type CheffyProfileMode,
  type CheffyProfilePayload
} from '$lib/kitchenProfile/cheffy';

/** Set once by the root layout from PUBLIC_KITCHEN_PROFILE_ENABLED. Off by default. */
export const kitchenProfileFlag = writable(false);

function storage(): ProfileStorage | null {
  if (!browser) return null;
  try {
    return localStorage;
  } catch {
    return null;
  }
}

interface ProfileState {
  pubkey: string;
  profile: KitchenProfile;
  meta: KitchenProfileMeta;
  signals: KitchenSignals;
}

function emptyState(pubkey = ''): ProfileState {
  return { pubkey, profile: emptyKitchenProfile(), meta: {}, signals: emptySignals() };
}

function readState(pubkey: string): ProfileState {
  if (!pubkey) return emptyState();
  const { profile, meta } = readKitchenMemory(storage(), pubkey);
  return { pubkey, profile, meta, signals: readAndPruneKitchenSignals(storage(), pubkey) };
}

const state = writable<ProfileState>(emptyState());

function normalize(pk: string | null | undefined): string {
  return String(pk ?? '')
    .trim()
    .toLowerCase();
}

let bound = false;
function bindAccount(): void {
  if (bound) return;
  bound = true;
  userPublickey.subscribe((pk) => {
    const pubkey = normalize(pk);
    state.set(readState(pubkey));
  });
}
bindAccount();

/** The signed-in account's saved profile, regardless of the flag (editor use). */
export const savedKitchenProfile: Readable<KitchenProfile> = derived(state, ($s) => $s.profile);

/** What features should use: empty when the flag is off or nobody is signed in. */
export const activeKitchenProfile: Readable<KitchenProfile> = derived(
  [state, kitchenProfileFlag],
  ([$s, $flag]) => ($flag && $s.pubkey ? $s.profile : emptyKitchenProfile())
);

/** How each saved preference was learned, for the signed-in account. */
export const kitchenProfileMeta: Readable<KitchenProfileMeta> = derived(state, ($s) => $s.meta);

/** The suggestion signal kept for the signed-in account (for the review screen). */
export const kitchenSignals: Readable<KitchenSignals> = derived(state, ($s) => $s.signals);

function commit(next: KitchenProfile, meta: KitchenProfileMeta): boolean {
  const { pubkey } = get(state);
  if (!kitchenProfileStorageKey(pubkey)) return false;
  // Write first; if the account changed meanwhile the key is the old one's,
  // and the visible state is only updated for the current account.
  const ok = writeKitchenProfile(storage(), pubkey, next, meta);
  if (!ok) return false;
  state.update((s) => (s.pubkey === pubkey ? readState(pubkey) : s));
  return true;
}

function commitSignals(next: KitchenSignals): boolean {
  const { pubkey } = get(state);
  if (!kitchenProfileStorageKey(pubkey)) return false;
  const ok = writeKitchenSignals(storage(), pubkey, next);
  if (!ok) return false;
  state.update((s) => (s.pubkey === pubkey ? readState(pubkey) : s));
  return true;
}

/**
 * Shared save path for the My Kitchen editor, Cheffy's "Remember this" and
 * an accepted suggestion. `source` records how the value was learned; it
 * only changes when the value does, so re-saving the editor with the same
 * values keeps "learned from Cheffy" intact.
 */
export function saveKitchenProfileField(
  field: KitchenProfileField,
  value: unknown,
  source: KitchenMemorySource = 'preferences'
): boolean {
  const { profile, meta } = get(state);
  const next = setKitchenProfileField(profile, field, value);
  const nextMeta = { ...meta };
  if (next[field] !== undefined && !sameKitchenProfileValue(next[field], profile[field])) {
    nextMeta[field] = { source, on: localDay() };
  }
  return commit(next, nextMeta);
}

/**
 * Forget one preference: the value and how it was learned. Forgetting the
 * weeknight limit also drops the picks kept for suggesting one.
 */
export function clearKitchenProfileFieldValue(field: KitchenProfileField): boolean {
  const { profile, meta, signals } = get(state);
  const nextMeta = { ...meta };
  delete nextMeta[field];
  const ok = commit(clearKitchenProfileField(profile, field), nextMeta);
  // Forgetting the goal also withdraws consent to share it: saving a goal
  // again later must not start sending it without a fresh opt-in.
  if (ok && field === 'dietaryGoal') setCheffySharesDietaryGoal(false);
  // Only when a saved limit is actually being forgotten: the editor clears
  // empty fields on every Save, which must not wipe picks toward a suggestion.
  const forgettingLimit = field === 'weeknightMaxMinutes' && profile.weeknightMaxMinutes !== undefined;
  if (ok && forgettingLimit && signals.picks.length) {
    commitSignals({ ...signals, picks: [] });
  }
  return ok;
}

/** Clear all saved preferences (the editor's "Clear all"). */
export function clearKitchenProfile(): boolean {
  return commit(emptyKitchenProfile(), {});
}

/** Forget everything Cheffy remembers on this device for this account: preferences, notes, picks, dismissals. */
export function forgetKitchenMemory(): boolean {
  setCheffySharesDietaryGoal(false);
  return clearKitchenProfile() && commitSignals(emptySignals());
}

// ── Weeknight limit suggestion (prototype) ────────────────────────

/** The current suggestion, or null. Always null when the flag is off or nobody is signed in. */
export const weeknightSuggestion: Readable<WeeknightLimitSuggestion | null> = derived(
  [state, kitchenProfileFlag],
  ([$s, $flag]) => ($flag && $s.pubkey ? weeknightLimitSuggestion($s.profile, $s.signals) : null)
);

/**
 * Record a recipe the cook picked themselves for a planner slot. Kept only
 * while a suggestion could still be made (flag on, signed in, no weeknight
 * limit saved, not dismissed) and only for Monday–Friday dinners with a
 * known time. Never call this for plans Cheffy generated.
 */
export function recordDeliberateDinnerPick(pick: {
  weekId: string;
  day: string;
  slot: string;
  minutes: number | null | undefined;
}): boolean {
  if (!get(kitchenProfileFlag)) return false;
  const { pubkey, profile, signals } = get(state);
  if (!pubkey || profile.weeknightMaxMinutes !== undefined || signals.dismissedWeeknightLimit) {
    return false;
  }
  const next = recordWeeknightDinnerPick(signals, pick);
  return next === signals ? false : commitSignals(next);
}

/**
 * The cook took a weeknight dinner pick back: cleared the slot or put a
 * note there. Its kept pick (if any) is removed. Safe to call for any slot.
 */
export function withdrawDeliberateDinnerPick(at: { weekId: string; day: string; slot: string }): boolean {
  if (at.slot !== 'dinner') return false;
  const { pubkey, signals } = get(state);
  if (!pubkey) return false;
  const next = withdrawWeeknightDinnerPick(signals, at);
  return next === signals ? false : commitSignals(next);
}

/** Save the suggested limit (only on the cook's tap). The picks are no longer needed. */
export function acceptWeeknightSuggestion(): boolean {
  const suggestion = get(weeknightSuggestion);
  if (!suggestion) return false;
  const ok = saveKitchenProfileField('weeknightMaxMinutes', suggestion.minutes, 'suggestion');
  if (ok) commitSignals({ ...get(state).signals, picks: [] });
  return ok;
}

/** Stop suggesting a weeknight limit and drop the picks kept for it. */
export function dismissWeeknightSuggestion(): boolean {
  return commitSignals({ picks: [], dismissedWeeknightLimit: localDay() });
}

// ── Cheffy "Use my cooking preferences" toggle (per account, this device) ──

const TOGGLE_PREFIX = 'zc.kitchenProfile.cheffyToggle.v1:';

function toggleKey(pubkey: string): string | null {
  const key = kitchenProfileStorageKey(pubkey);
  return key ? TOGGLE_PREFIX + pubkey : null;
}

const toggleState = writable(false);
userPublickey.subscribe((pk) => {
  const key = toggleKey(normalize(pk));
  let on = false;
  try {
    on = Boolean(key && storage()?.getItem(key) === '1');
  } catch {
    on = false;
  }
  toggleState.set(on);
});

/** Off by default. Only meaningful while the flag is on. */
export const cheffyUsesProfile: Readable<boolean> = derived(
  [toggleState, kitchenProfileFlag],
  ([$on, $flag]) => $flag && $on
);

export function setCheffyUsesProfile(on: boolean): void {
  const key = toggleKey(normalize(get(userPublickey)));
  if (!key) return;
  try {
    if (on) storage()?.setItem(key, '1');
    else storage()?.removeItem(key);
  } catch {
    // private mode: keep it for this session only
  }
  toggleState.set(on);
}

// ── "Share my dietary goal" (separate opt-in, per account, this device) ──
//
// The goal is closer to health data than servings or time, so turning on
// "Use my cooking preferences" is not enough to send it: the cook turns
// this on separately. Off by default; forgetting the goal turns it off.

const GOAL_TOGGLE_PREFIX = 'zc.kitchenProfile.cheffyGoalToggle.v1:';

function goalToggleKey(pubkey: string): string | null {
  const key = kitchenProfileStorageKey(pubkey);
  return key ? GOAL_TOGGLE_PREFIX + pubkey : null;
}

const goalToggleState = writable(false);
userPublickey.subscribe((pk) => {
  const key = goalToggleKey(normalize(pk));
  let on = false;
  try {
    on = Boolean(key && storage()?.getItem(key) === '1');
  } catch {
    on = false;
  }
  goalToggleState.set(on);
});

/** Only meaningful while the flag and "Use my cooking preferences" are on. */
export const cheffySharesDietaryGoal: Readable<boolean> = derived(
  [goalToggleState, cheffyUsesProfile],
  ([$on, $uses]) => $uses && $on
);

export function setCheffySharesDietaryGoal(on: boolean): void {
  const key = goalToggleKey(normalize(get(userPublickey)));
  if (!key) return;
  try {
    if (on) storage()?.setItem(key, '1');
    else storage()?.removeItem(key);
  } catch {
    // private mode: keep it for this session only
  }
  goalToggleState.set(on);
}

// ── Cheffy request helper ─────────────────────────────────────────

/**
 * The `kitchenProfile` value for one Cheffy request: only the saved fields
 * that apply to this message and that it doesn't override. `undefined`
 * (key left out of the body) when the flag or toggle is off, nobody is
 * signed in, or nothing applies. Never includes pantry contents.
 */
export function cheffyProfileForRequest(
  prompt: string,
  mode: CheffyProfileMode,
  /** The cook's earlier messages in this chat: a one-time request there keeps winning. */
  earlierMessages: readonly string[] = []
): CheffyProfilePayload | undefined {
  if (!get(cheffyUsesProfile)) return undefined;
  const profile = get(activeKitchenProfile);
  const { applies } = cheffyProfileApplicability(profile, {
    prompt,
    mode,
    earlierMessages,
    shareDietaryGoal: get(cheffySharesDietaryGoal)
  });
  return buildCheffyProfilePayload(profile, applies);
}
