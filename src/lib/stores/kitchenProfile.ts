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
  type DietaryGoal,
  type KitchenMemoryNote,
  type KitchenMemorySource,
  type KitchenProfile,
  type KitchenProfileField,
  type KitchenProfileMeta,
  type ProfileStorage
} from '$lib/kitchenProfile/profile';
import { sameSwap, withSwap, type UsualSwap } from '$lib/kitchenProfile/swaps';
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

/**
 * Set by the root layout from PUBLIC_NOURISH_CARB_LINE_ENABLED. Off by
 * default; the line also needs `kitchenProfileFlag`.
 */
export const nourishCarbLineFlag = writable(false);

/**
 * Set by the root layout from PUBLIC_USUAL_SWAPS_ENABLED ("Swaps I always
 * make"). Off by default; swaps also need `kitchenProfileFlag`. Off: saved
 * swaps stay stored but no feature sees them, and forgetting still removes them.
 */
export const usualSwapsFlag = writable(false);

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
export const savedKitchenProfile: Readable<KitchenProfile> = derived(
  [state, usualSwapsFlag],
  ([$s, $swaps]) =>
    $swaps || !$s.profile.swaps ? $s.profile : clearKitchenProfileField($s.profile, 'swaps')
);

/** What features should use: empty when the flag is off or nobody is signed in. */
export const activeKitchenProfile: Readable<KitchenProfile> = derived(
  [state, savedKitchenProfile, kitchenProfileFlag],
  ([$s, $saved, $flag]) => ($flag && $s.pubkey ? $saved : emptyKitchenProfile())
);

/** The swaps Sous Chef reminds the cook about. Empty when either flag is off. */
export const usualSwaps: Readable<UsualSwap[]> = derived(
  activeKitchenProfile,
  ($profile) => $profile.swaps ?? []
);

/** Swaps are stored, even with their switch off, so the cook can still remove them. */
export const hasStoredSwaps: Readable<boolean> = derived(state, ($s) => Boolean($s.profile.swaps));

/** The saved goal, when it has a carb limit to compare a recipe with. Null when either flag is off. */
export const nourishCarbGoal: Readable<DietaryGoal | null> = derived(
  [activeKitchenProfile, nourishCarbLineFlag],
  ([$profile, $flag]) =>
    $flag && $profile.dietaryGoal?.maxCarbsPerServing !== undefined ? $profile.dietaryGoal : null
);

/** How each saved preference was learned, for the signed-in account. */
export const kitchenProfileMeta: Readable<KitchenProfileMeta> = derived(state, ($s) => $s.meta);

/** The suggestion signal kept for the signed-in account (for the review screen). */
export const kitchenSignals: Readable<KitchenSignals> = derived(state, ($s) => $s.signals);

// ── Staying current across tabs ───────────────────────────────────
//
// Every tab of this origin shares the same localStorage. Another tab can
// forget a preference, withdraw consent or turn automatic memory off at any
// time, so this tab never writes from, or shares, a remembered copy:
// - every write starts from what is stored now (`current()`), and
// - request payloads are built from what is stored now
//   (`refreshKitchenProfile()` first), and
// - `storage` events (and focus) refresh the stores, so the UI follows.

function sameState(a: ProfileState, b: ProfileState): boolean {
  return (
    a.pubkey === b.pubkey &&
    JSON.stringify([a.profile, a.meta, a.signals]) === JSON.stringify([b.profile, b.meta, b.signals])
  );
}

/** The signed-in account's stored state, read now (the store is updated to match). */
function current(): ProfileState {
  const pubkey = normalize(get(userPublickey));
  const fresh = readState(pubkey);
  if (!sameState(get(state), fresh)) state.set(fresh);
  return fresh;
}

// Every write that changes a field gives it a new revision: a random token,
// stored per account (tokens only, no values) so every tab sees it. An
// automatic-memory Undo only applies while the revision it recorded is
// still current, so an older Undo, in this tab or another, can never
// overwrite a newer change, even one that happens to store the same value.
// Random rather than counted, so forgetting everything can remove them
// without an old Undo ever matching a later save.
const REVISIONS_PREFIX = 'zc.kitchenProfile.revisions.v1:';
/** This tab's own revisions, used when storage can't be written (private mode). */
const memoryRevisions = new Map<string, string>();

function newRevision(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

function readRevisions(pubkey: string): Partial<Record<KitchenProfileField, string>> {
  if (!kitchenProfileStorageKey(pubkey)) return {};
  try {
    const raw = JSON.parse(storage()?.getItem(REVISIONS_PREFIX + pubkey) ?? 'null');
    const out: Partial<Record<KitchenProfileField, string>> = {};
    for (const field of KITCHEN_PROFILE_FIELDS) {
      const t = raw?.[field];
      if (typeof t === 'string' && t.length <= 64) out[field] = t;
    }
    return out;
  } catch {
    return {};
  }
}

function fieldRevision(pubkey: string, field: KitchenProfileField): string {
  return readRevisions(pubkey)[field] ?? memoryRevisions.get(`${pubkey}:${field}`) ?? '';
}

function bumpRevisions(pubkey: string, fields: KitchenProfileField[]): void {
  if (!fields.length) return;
  const next = readRevisions(pubkey);
  for (const field of fields) {
    const t = newRevision();
    next[field] = t;
    memoryRevisions.set(`${pubkey}:${field}`, t);
  }
  try {
    storage()?.setItem(REVISIONS_PREFIX + pubkey, JSON.stringify(next));
  } catch {
    // private mode: this tab's own revisions still guard its Undo
  }
}

function forgetRevisions(pubkey: string): void {
  for (const field of KITCHEN_PROFILE_FIELDS) memoryRevisions.set(`${pubkey}:${field}`, newRevision());
  try {
    storage()?.removeItem(REVISIONS_PREFIX + pubkey);
  } catch {
    // nothing stored
  }
}

function commit(
  next: KitchenProfile,
  meta: KitchenProfileMeta,
  /** Fields to give a new revision even if they stored the same value (an explicit save). */
  alsoRevise: KitchenProfileField[] = []
): boolean {
  const pubkey = normalize(get(userPublickey));
  if (!kitchenProfileStorageKey(pubkey)) return false;
  const before = readKitchenMemory(storage(), pubkey);
  // Consent to share a dietary goal belongs to the goal it was given for.
  // A goal saved where none is saved now starts unshared, even if a stale
  // opt-in is still stored (left by an older build's "Clear all", or by
  // another tab). Withdrawn before the goal is written, so no payload can
  // ever see the new goal together with the old consent.
  if (before.profile.dietaryGoal === undefined && next.dietaryGoal !== undefined) {
    withdrawGoalConsent(pubkey);
  }
  const ok = writeKitchenProfile(storage(), pubkey, next, meta);
  if (!ok) return false;
  reviseChanged(pubkey, before, alsoRevise);
  current();
  return true;
}

function reviseChanged(
  pubkey: string,
  before: { profile: KitchenProfile; meta: KitchenProfileMeta },
  alsoRevise: KitchenProfileField[] = []
): void {
  const after = readKitchenMemory(storage(), pubkey);
  bumpRevisions(
    pubkey,
    KITCHEN_PROFILE_FIELDS.filter(
      (field) =>
        alsoRevise.includes(field) ||
        !sameKitchenProfileValue(before.profile[field], after.profile[field]) ||
        !sameKitchenProfileValue(before.meta[field], after.meta[field])
    )
  );
}

/**
 * For syncing between devices: `write` stores what another one saved. An older
 * Undo no longer applies to whatever that changed.
 */
export function writeSyncedProfile(pubkey: string, write: () => boolean): boolean {
  if (!kitchenProfileStorageKey(pubkey) || pubkey !== normalize(get(userPublickey))) return false;
  const before = readKitchenMemory(storage(), pubkey);
  const ok = write();
  reviseChanged(pubkey, before);
  refreshKitchenProfile();
  return ok;
}

function commitSignals(next: KitchenSignals): boolean {
  const pubkey = normalize(get(userPublickey));
  if (!kitchenProfileStorageKey(pubkey)) return false;
  const ok = writeKitchenSignals(storage(), pubkey, next);
  if (!ok) return false;
  current();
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
  source: KitchenMemorySource = 'preferences',
  opts: {
    /**
     * Only change a value that is still saved: an edit of a preference that
     * was forgotten meanwhile (say, in another tab) must not bring it back.
     */
    onlyIfSaved?: boolean;
  } = {}
): boolean {
  const { profile, meta } = current();
  if (opts.onlyIfSaved && profile[field] === undefined) return true;
  const next = setKitchenProfileField(profile, field, value);
  const nextMeta = { ...meta };
  if (next[field] !== undefined && !sameKitchenProfileValue(next[field], profile[field])) {
    nextMeta[field] = { source, on: localDay() };
  }
  // The cook chose this value, even if it is the one already saved: an
  // earlier automatic save's Undo must no longer remove it. (A repeated
  // automatic statement doesn't come through here and stays a no-op.)
  return commit(next, nextMeta, next[field] !== undefined ? [field] : []);
}

/**
 * Forget one preference: the value and how it was learned. Forgetting the
 * weeknight limit also drops the picks kept for suggesting one.
 */
export function clearKitchenProfileFieldValue(field: KitchenProfileField): boolean {
  const { profile, meta, signals } = current();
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

const COULD_NOT_SAVE = "Couldn't save on this device. Check that site storage is allowed.";

/** Add a swap, or change `replacing`. Starts from what is stored now. Returns why not, or null. */
export function saveUsualSwap(
  input: { from: string; to: string },
  replacing: UsualSwap | null = null
): string | null {
  const next = withSwap(current().profile.swaps ?? [], input, replacing);
  if ('error' in next) return next.error;
  return saveKitchenProfileField('swaps', next.swaps) ? null : COULD_NOT_SAVE;
}

export function forgetUsualSwap(swap: UsualSwap): boolean {
  const left = (current().profile.swaps ?? []).filter((s) => !sameSwap(s, swap));
  return left.length
    ? saveKitchenProfileField('swaps', left)
    : clearKitchenProfileFieldValue('swaps');
}

/**
 * Clear all saved preferences (the editor's "Clear all"). Clearing the goal
 * also withdraws consent to share it, as forgetting the goal alone does.
 * Picks, dismissals and Undo history stay: that is Forget everything.
 */
export function clearKitchenProfile(): boolean {
  withdrawGoalConsent(normalize(get(userPublickey)));
  return commit(emptyKitchenProfile(), {});
}

/** Forget everything Cheffy remembers on this device for this account: preferences, notes, picks, dismissals. */
export function forgetKitchenMemory(): boolean {
  const ok = clearKitchenProfile() && commitSignals(emptySignals());
  if (ok) forgetRevisions(normalize(get(userPublickey)));
  return ok;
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
  const { pubkey, profile, signals } = current();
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
  const { pubkey, signals } = current();
  if (!pubkey) return false;
  const next = withdrawWeeknightDinnerPick(signals, at);
  return next === signals ? false : commitSignals(next);
}

/** Save the suggested limit (only on the cook's tap). The picks are no longer needed. */
export function acceptWeeknightSuggestion(): boolean {
  current();
  const suggestion = get(weeknightSuggestion);
  if (!suggestion) return false;
  const ok = saveKitchenProfileField('weeknightMaxMinutes', suggestion.minutes, 'suggestion');
  if (ok) commitSignals({ ...current().signals, picks: [] });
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

function readFlag(key: string | null): boolean {
  try {
    return Boolean(key && storage()?.getItem(key) === '1');
  } catch {
    return false;
  }
}

const toggleState = writable(false);
userPublickey.subscribe((pk) => toggleState.set(readFlag(toggleKey(normalize(pk)))));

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
userPublickey.subscribe((pk) => goalToggleState.set(readFlag(goalToggleKey(normalize(pk)))));

/** Only meaningful while the flag and "Use my cooking preferences" are on. */
export const cheffySharesDietaryGoal: Readable<boolean> = derived(
  [goalToggleState, cheffyUsesProfile],
  ([$on, $uses]) => $uses && $on
);

export function setCheffySharesDietaryGoal(on: boolean): void {
  const key = goalToggleKey(normalize(get(userPublickey)));
  if (!key) return;
  // Consent is for a saved goal: a goal forgotten meanwhile (in another
  // tab) can't be shared by a stale toggle.
  if (on && current().profile.dietaryGoal === undefined) {
    goalToggleState.set(readFlag(key));
    return;
  }
  try {
    if (on) storage()?.setItem(key, '1');
    else storage()?.removeItem(key);
  } catch {
    // private mode: keep it for this session only
  }
  goalToggleState.set(on);
}

/** Withdraw consent to share the dietary goal: stored and in this tab. */
function withdrawGoalConsent(pubkey: string): void {
  const key = goalToggleKey(pubkey);
  if (key) {
    try {
      storage()?.removeItem(key);
    } catch {
      // private mode: nothing stored
    }
  }
  goalToggleState.set(false);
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
  earlierMessages: readonly string[] = [],
  opts: { hasRecipeServings?: boolean } = {}
): CheffyProfilePayload | undefined {
  // Built from what is stored now: another tab may have forgotten a
  // preference or withdrawn consent since this one last looked.
  refreshKitchenProfile();
  if (!get(cheffyUsesProfile)) return undefined;
  const profile = get(activeKitchenProfile);
  const { applies, swaps } = cheffyProfileApplicability(profile, {
    prompt,
    mode,
    earlierMessages,
    shareDietaryGoal: get(cheffySharesDietaryGoal),
    hasRecipeServings: opts.hasRecipeServings
  });
  return buildCheffyProfilePayload(profile, applies, swaps);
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

/** Change one setting on top of what is stored now (another tab may have changed the other). */
function writeAutoSettings(patch: { off?: boolean; introDone?: boolean }): void {
  const pubkey = normalize(get(userPublickey));
  const key = autoKey(pubkey);
  if (!key) return;
  const next: AutoMemorySettings = { ...readAutoSettings(pubkey) };
  if (patch.off !== undefined) {
    if (patch.off) next.off = true;
    else delete next.off;
  }
  if (patch.introDone) next.introDone = true;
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
  writeAutoSettings({ off: !on });
}

export function dismissAutoMemoryIntro(): void {
  writeAutoSettings({ introDone: true });
}

/**
 * Re-read everything this account has stored on this device: preferences,
 * notes, picks, sharing opt-ins and the automatic-memory setting. Called
 * before writes and payloads, and when another tab changes storage.
 */
export function refreshKitchenProfile(): void {
  const pubkey = normalize(get(userPublickey));
  current();
  const uses = readFlag(toggleKey(pubkey));
  if (get(toggleState) !== uses) toggleState.set(uses);
  const goal = readFlag(goalToggleKey(pubkey));
  if (get(goalToggleState) !== goal) goalToggleState.set(goal);
  const settings = readAutoSettings(pubkey);
  const a = get(autoState);
  if (a.pubkey !== pubkey || JSON.stringify(a.settings) !== JSON.stringify(settings)) {
    autoState.set({ pubkey, settings });
  }
}

/** Refresh when another tab changes this account's storage. Returns a stop function. */
export function watchOtherTabs(target: {
  addEventListener: (type: string, fn: (e: { key?: string | null }) => void) => void;
  removeEventListener: (type: string, fn: (e: { key?: string | null }) => void) => void;
}): () => void {
  const onStorage = (e: { key?: string | null }) => {
    // key null: storage was cleared.
    if (e.key == null || e.key.startsWith('zc.kitchenProfile.')) refreshKitchenProfile();
  };
  // Focus is a backstop for browsers that throttle storage events in background tabs.
  const onFocus = () => refreshKitchenProfile();
  target.addEventListener('storage', onStorage);
  target.addEventListener('focus', onFocus);
  return () => {
    target.removeEventListener('storage', onStorage);
    target.removeEventListener('focus', onFocus);
  };
}

if (browser && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  watchOtherTabs(window as unknown as Parameters<typeof watchOtherTabs>[0]);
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
  revision: string;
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
  // The setting may have been turned off in another tab: read it now.
  refreshKitchenProfile();
  if (!get(cheffyAutoMemory)) return null;
  const { pubkey, profile, meta } = current();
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
  if (!readAutoSettings(pubkey).introDone) dismissAutoMemoryIntro();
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
  const pubkey = normalize(get(userPublickey));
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
  const pubkey = normalize(get(userPublickey));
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
