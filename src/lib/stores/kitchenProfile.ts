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
  KITCHEN_PROFILE_FIELDS,
  clearKitchenProfileField,
  emptyKitchenProfile,
  kitchenProfileStorageKey,
  localDay,
  readKitchenMemory,
  sameKitchenProfileValue,
  setKitchenProfileField,
  writeKitchenProfile,
  type KitchenMemoryNote,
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
import { pendingAutoMemory, type AutoMemoryField } from '$lib/kitchenProfile/autoMemory';
import {
  buildCheffyProfilePayload,
  cheffyProfileApplicability,
  type CheffyProfileMode,
  type CheffyProfilePayload
} from '$lib/kitchenProfile/cheffy';

/** Set once by the root layout from PUBLIC_KITCHEN_PROFILE_ENABLED. Off by default. */
export const kitchenProfileFlag = writable(false);

/**
 * Set by the root layout from PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED. Off by
 * default; automatic memory also needs `kitchenProfileFlag`. Off: the
 * manual "Remember this" card works exactly as before.
 */
export const cheffyAutoMemoryFlag = writable(false);

/** Both flags on: the automatic-memory experience is available. */
export const cheffyAutoMemoryAvailable: Readable<boolean> = derived(
  [kitchenProfileFlag, cheffyAutoMemoryFlag],
  ([$profile, $auto]) => $profile && $auto
);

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

// Every write that changes a field bumps that field's revision (per
// account, this tab). An automatic-memory Undo only applies while the
// revision it recorded is still current, so an older Undo can never
// overwrite a newer change, even one that happens to store the same value.
const revisions = new Map<string, number>();
function revisionKey(pubkey: string, field: KitchenProfileField): string {
  return `${pubkey}:${field}`;
}
function fieldRevision(pubkey: string, field: KitchenProfileField): number {
  return revisions.get(revisionKey(pubkey, field)) ?? 0;
}

function commit(next: KitchenProfile, meta: KitchenProfileMeta): boolean {
  const { pubkey, profile: before, meta: beforeMeta } = get(state);
  if (!kitchenProfileStorageKey(pubkey)) return false;
  // Write first; if the account changed meanwhile the key is the old one's,
  // and the visible state is only updated for the current account.
  const ok = writeKitchenProfile(storage(), pubkey, next, meta);
  if (!ok) return false;
  const after = readKitchenMemory(storage(), pubkey);
  for (const field of KITCHEN_PROFILE_FIELDS) {
    if (
      !sameKitchenProfileValue(before[field], after.profile[field]) ||
      !sameKitchenProfileValue(beforeMeta[field], after.meta[field])
    ) {
      revisions.set(revisionKey(pubkey, field), fieldRevision(pubkey, field) + 1);
    }
  }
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

// ── Automatic memory (household size, weeknight dinner limit) ────────
//
// On by default while the beta flag is on; the cook can turn it off in
// My Kitchen → Preferences. Per account, this device. Stored as one small
// JSON value: `off` when turned off, and whether the one-time note that
// explains it near the composer was dismissed or has done its job.

const AUTO_PREFIX = 'zc.kitchenProfile.autoMemory.v1:';

interface AutoMemorySettings {
  off?: true;
  /** The explanation near the composer: dismissed, or retired by the first automatic save. */
  introDone?: true;
}

function autoKey(pubkey: string): string | null {
  const key = kitchenProfileStorageKey(pubkey);
  return key ? AUTO_PREFIX + pubkey : null;
}

function readAutoSettings(pubkey: string): AutoMemorySettings {
  const key = autoKey(pubkey);
  if (!key) return {};
  try {
    const raw = JSON.parse(storage()?.getItem(key) ?? 'null');
    if (!raw || typeof raw !== 'object') return {};
    const out: AutoMemorySettings = {};
    if (raw.off === true) out.off = true;
    if (raw.introDone === true) out.introDone = true;
    return out;
  } catch {
    return {};
  }
}

const autoState = writable<{ pubkey: string; settings: AutoMemorySettings }>({
  pubkey: '',
  settings: {}
});
userPublickey.subscribe((pk) => {
  const pubkey = normalize(pk);
  autoState.set({ pubkey, settings: readAutoSettings(pubkey) });
});

function writeAutoSettings(next: AutoMemorySettings): void {
  const pubkey = normalize(get(userPublickey));
  const key = autoKey(pubkey);
  if (!key) return;
  try {
    if (next.off || next.introDone) storage()?.setItem(key, JSON.stringify(next));
    else storage()?.removeItem(key);
  } catch {
    // private mode: keep it for this session only
  }
  autoState.set({ pubkey, settings: next });
}

/** The setting itself (for the toggle), regardless of the flag. On unless turned off. */
export const autoMemorySetting: Readable<boolean> = derived(autoState, ($a) => !$a.settings.off);

/** Automatic memory is running: both flags on, signed in, setting on. */
export const cheffyAutoMemory: Readable<boolean> = derived(
  [autoState, cheffyAutoMemoryAvailable],
  ([$a, $flag]) => $flag && Boolean(kitchenProfileStorageKey($a.pubkey)) && !$a.settings.off
);

/** Show the one-time explanation near the composer. */
export const autoMemoryIntroVisible: Readable<boolean> = derived(
  [autoState, cheffyAutoMemory],
  ([$a, $on]) => $on && !$a.settings.introDone
);

export function setAutoMemory(on: boolean): void {
  const { settings } = get(autoState);
  const next = { ...settings };
  if (on) delete next.off;
  else next.off = true;
  writeAutoSettings(next);
}

export function dismissAutoMemoryIntro(): void {
  writeAutoSettings({ ...get(autoState).settings, introDone: true });
}

/** One field's saved state: value plus how it was learned. */
export interface FieldSnapshot {
  value?: number;
  note?: KitchenMemoryNote;
}

export interface AutoMemoryEntry {
  field: AutoMemoryField;
  before: FieldSnapshot;
  after: { value: number; note: KitchenMemoryNote };
  /** The field's revision right after this save. Undo needs it to still be current. */
  revision: number;
}

/** What one message changed, for the inline notice and its Undo. */
export interface AutoMemoryChange {
  pubkey: string;
  entries: AutoMemoryEntry[];
}

/**
 * Save what the cook's own message clearly states about household size and
 * weeknight dinner limits. Runs on the device only; returns null when
 * nothing changed (off, signed out, nothing clear, or the same as saved).
 */
export function rememberFromCheffyMessage(
  message: string,
  /** The account the message was sent from. Nothing is saved if another account is active now. */
  expectedPubkey?: string
): AutoMemoryChange | null {
  if (!get(cheffyAutoMemory)) return null;
  const { pubkey, profile, meta } = get(state);
  if (!kitchenProfileStorageKey(pubkey)) return null;
  if (expectedPubkey !== undefined && normalize(expectedPubkey) !== pubkey) return null;
  const pending = pendingAutoMemory(profile, message);
  if (!pending.length) return null;
  const note: KitchenMemoryNote = { source: 'cheffy-auto', on: localDay() };
  let next = profile;
  const nextMeta = { ...meta };
  for (const v of pending) {
    next = setKitchenProfileField(next, v.field, v.value);
    nextMeta[v.field] = note;
  }
  if (!commit(next, nextMeta)) return null;
  // The first automatic save retires the explanation; the notice takes over.
  if (!get(autoState).settings.introDone) dismissAutoMemoryIntro();
  return {
    pubkey,
    entries: pending.map((v) => ({
      field: v.field,
      before: {
        ...(profile[v.field] !== undefined ? { value: profile[v.field] as number } : {}),
        ...(meta[v.field] ? { note: meta[v.field] } : {})
      },
      after: { value: v.value, note },
      revision: fieldRevision(pubkey, v.field)
    }))
  };
}

/** Can this change still be undone? Same account, and nothing changed those fields since. */
export function canUndoAutoMemory(change: AutoMemoryChange | null): boolean {
  if (!change) return false;
  const { pubkey } = get(state);
  if (pubkey !== change.pubkey) return false;
  const stored = readKitchenMemory(storage(), pubkey);
  return change.entries.some((e) => entryIsCurrent(e, pubkey, stored));
}

function entryIsCurrent(
  e: AutoMemoryEntry,
  pubkey: string,
  stored: { profile: KitchenProfile; meta: KitchenProfileMeta }
): boolean {
  return (
    fieldRevision(pubkey, e.field) === e.revision &&
    sameKitchenProfileValue(stored.profile[e.field], e.after.value) &&
    sameKitchenProfileValue(stored.meta[e.field], e.after.note)
  );
}

export type UndoAutoMemoryResult = 'undone' | 'stale' | 'failed';

/**
 * Put back what was saved before this change: the previous value and how
 * it was learned, or nothing if there was no value. Only fields this
 * change still owns are touched; a field changed since (by the cook, a
 * newer message, or another Undo) is left as it is.
 */
export function undoAutoMemory(change: AutoMemoryChange): UndoAutoMemoryResult {
  const { pubkey } = get(state);
  if (pubkey !== change.pubkey || !kitchenProfileStorageKey(pubkey)) return 'stale';
  const stored = readKitchenMemory(storage(), pubkey);
  const current = change.entries.filter((e) => entryIsCurrent(e, pubkey, stored));
  if (!current.length) return 'stale';
  let next = stored.profile;
  const nextMeta = { ...stored.meta };
  for (const e of current) {
    if (e.before.value === undefined) {
      next = clearKitchenProfileField(next, e.field);
      delete nextMeta[e.field];
    } else {
      next = setKitchenProfileField(next, e.field, e.before.value);
      if (e.before.note) nextMeta[e.field] = e.before.note;
      else delete nextMeta[e.field];
    }
  }
  return commit(next, nextMeta) ? 'undone' : 'failed';
}
