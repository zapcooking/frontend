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
 */

import { browser } from '$app/environment';
import { derived, get, writable, type Readable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import {
  clearKitchenProfileField,
  emptyKitchenProfile,
  kitchenProfileStorageKey,
  readKitchenProfile,
  setKitchenProfileField,
  writeKitchenProfile,
  type KitchenProfile,
  type KitchenProfileField,
  type ProfileStorage
} from '$lib/kitchenProfile/profile';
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
}

const state = writable<ProfileState>({ pubkey: '', profile: emptyKitchenProfile() });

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
    state.set({ pubkey, profile: pubkey ? readKitchenProfile(storage(), pubkey) : {} });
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

function commit(next: KitchenProfile): boolean {
  const { pubkey } = get(state);
  if (!kitchenProfileStorageKey(pubkey)) return false;
  // Write first; if the account changed meanwhile the key is the old one's,
  // and the visible state is only updated for the current account.
  const ok = writeKitchenProfile(storage(), pubkey, next);
  if (!ok) return false;
  state.update((s) =>
    s.pubkey === pubkey ? { pubkey, profile: readKitchenProfile(storage(), pubkey) } : s
  );
  return true;
}

/** Shared save path for the My Kitchen editor and Cheffy's "Remember this". */
export function saveKitchenProfileField(field: KitchenProfileField, value: unknown): boolean {
  return commit(setKitchenProfileField(get(state).profile, field, value));
}

export function clearKitchenProfileFieldValue(field: KitchenProfileField): boolean {
  return commit(clearKitchenProfileField(get(state).profile, field));
}

export function clearKitchenProfile(): boolean {
  return commit(emptyKitchenProfile());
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

// ── Cheffy request helper ─────────────────────────────────────────

/**
 * The `kitchenProfile` value for one Cheffy request: only the saved fields
 * that apply to this message and that it doesn't override. `undefined`
 * (key left out of the body) when the flag or toggle is off, nobody is
 * signed in, or nothing applies. Never includes pantry contents.
 */
export function cheffyProfileForRequest(
  prompt: string,
  mode: CheffyProfileMode
): CheffyProfilePayload | undefined {
  if (!get(cheffyUsesProfile)) return undefined;
  const profile = get(activeKitchenProfile);
  const { applies } = cheffyProfileApplicability(profile, { prompt, mode });
  return buildCheffyProfilePayload(profile, applies);
}
