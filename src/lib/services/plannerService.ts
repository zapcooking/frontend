/**
 * Meal Planner Service
 *
 * Encrypted meal-plan storage on kind 30078 (NIP-78) with NIP-44
 * self-encryption, mirroring groceryService's skeleton with two
 * deliberate deviations per docs/mealplan-contract.md:
 *
 * - d-tags are deterministic (`mealplan-{isoWeek}`), so reads use exact
 *   multi-value `#d` filters instead of grocery's fetch-all-and-filter.
 * - NO plaintext recipe `a` tags on the event — coordinates live only
 *   inside the encrypted payload (privacy posture: a plaintext
 *   coordinate plus a week-stamped d-tag leaks what you're cooking).
 *
 * Decrypt failures are surfaced as distinguishable results, never as
 * "no plan" — the UI must be able to render "couldn't unlock this
 * week" (signer denials trip the shared decrypt circuit breaker).
 */

import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { ndk, userPublickey, ndkReady } from '$lib/nostr';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import {
  encrypt,
  decrypt,
  detectEncryptionMethod,
  type DecryptOptions,
  type EncryptionMethod
} from '$lib/encryptionService';
import type { AskAgain } from '$lib/askAgain';
import { whenExtensionRestored } from '$lib/extensionRestore';
import { getOutboxRelays } from '$lib/relayListCache';
import { readOwnRecords } from '$lib/services/ownRecords';
import { readBeforeSave, tellTabs } from '$lib/services/saveTurn';
import { readCurrent } from '$lib/services/relayRecheck';
import type { SilentRelays } from '$lib/services/silentRelays';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import { dTagForWeek, weekIdFromDTag } from '$lib/mealplan/week';
import { isNewerVersion, type ListVersion } from '$lib/grocery/deleteStopped';
import {
  createEmptyMealPlan,
  serializeMealPlan,
  validateMealPlanPayload,
  type MealPlan
} from '$lib/mealplan/schema';

const MEALPLAN_KIND = 30078;

export type MealPlanFetchResult =
  | {
      status: 'ok';
      weekId: string;
      plan: MealPlan;
      /** schemaVersion > 1: render, never write back (contract rule 1). */
      readOnly: boolean;
      event: NDKEvent;
      encryptionMethod: EncryptionMethod;
    }
  | {
      status: 'decrypt-failed';
      weekId: string;
      event: NDKEvent;
      error: string;
    }
  /** Not found, but not enough relays answered to know. Never treat this as an empty week. */
  | { status: 'unavailable'; weekId: string; event?: undefined };

/** The cook tapped "Retry", so the signer may be asked again about the week on screen. */
export interface WeekTap {
  again: AskAgain;
  weekId: string;
}

/**
 * Fetch and decrypt meal plans for a set of week ids.
 *
 * Returns a Map keyed by weekId. An absent key means relays confirmed no
 * plan exists for that week; a present key is a decrypted plan, an explicit
 * decrypt failure, or a week that couldn't be read.
 */
export async function fetchMealPlans(
  weekIds: string[],
  tap?: WeekTap
): Promise<Map<string, MealPlanFetchResult>> {
  const results = new Map<string, MealPlanFetchResult>();

  if (!browser || weekIds.length === 0) {
    return results;
  }

  const unavailable = () => {
    for (const weekId of weekIds) {
      if (!results.has(weekId)) results.set(weekId, { status: 'unavailable', weekId });
    }
    return results;
  };

  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!pubkey || !ndkInstance) {
    console.warn('[PlannerService] Not logged in or NDK not available');
    return unavailable();
  }

  await ndkReady;

  // Deterministic d-tags let us do exact multi-value #d matching —
  // no fetch-all-and-filter (relays can't prefix-match d-tags).
  const { events, complete } = await readOwnRecords(ndkInstance, pubkey, MEALPLAN_KIND, {
    dTags: weekIds.map(dTagForWeek)
  });
  const found = new Map<string, NDKEvent>();
  for (const event of events) {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
    const weekId = dTag ? weekIdFromDTag(dTag) : null;
    if (weekId && weekIds.includes(weekId)) found.set(weekId, event);
  }
  const read = async (weekId: string, options?: DecryptOptions) => {
    const event = found.get(weekId);
    if (event) results.set(weekId, await decryptMealPlanEvent(weekId, event, pubkey, options));
  };
  // The week the cook is waiting for goes first.
  if (tap) await read(tap.weekId, { again: tap.again });
  for (const weekId of found.keys()) {
    if (!results.has(weekId)) await read(weekId, tap && { alongside: tap.again });
  }
  return complete ? results : unavailable();
}

/** Fetch a single week's plan. Null = relays confirmed no plan exists for that week. */
export async function fetchMealPlan(weekId: string): Promise<MealPlanFetchResult | null> {
  const results = await fetchMealPlans([weekId]);
  return results.get(weekId) || null;
}

async function decryptMealPlanEvent(
  weekId: string,
  event: NDKEvent,
  pubkey: string,
  options?: DecryptOptions
): Promise<MealPlanFetchResult> {
  if (!event.content) {
    return { status: 'decrypt-failed', weekId, event, error: 'Event missing content' };
  }

  try {
    const method = detectEncryptionMethod(event.content);
    await whenExtensionRestored();
    const plaintext = await decrypt(pubkey, event.content, method, options);
    const payload = JSON.parse(plaintext);

    const validated = validateMealPlanPayload(payload, weekId);
    if (!validated) {
      return { status: 'decrypt-failed', weekId, event, error: 'Malformed meal plan payload' };
    }

    return {
      status: 'ok',
      weekId,
      plan: validated.plan,
      readOnly: validated.readOnly,
      event,
      encryptionMethod: method
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[PlannerService] Failed to decrypt/parse meal plan:', {
      message,
      weekId,
      hasContent: !!event.content,
      contentLength: event.content?.length || 0
    });
    return { status: 'decrypt-failed', weekId, event, error: message };
  }
}

export type CurrentMealPlan =
  | { status: 'ok'; plan: MealPlan; createdAt: number }
  /**
   * The current version can't be confirmed or can't be edited here: relays
   * didn't answer, none returned this week, it couldn't be unlocked, or a
   * newer app made it. Never read this as an empty week.
   */
  | { status: 'unconfirmed' };

/** The week's current version, straight from relays, for checking before a save. */
export async function readCurrentMealPlan(
  weekId: string,
  again?: AskAgain
): Promise<CurrentMealPlan> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return { status: 'unconfirmed' };
  await ndkReady;
  const dTag = dTagForWeek(weekId);
  const read = await readCurrent(ndkInstance, pubkey, { kinds: [MEALPLAN_KIND], '#d': [dTag] });
  const event = read.status === 'confirmed' ? read.events.get(dTag) : undefined;
  if (!event) return { status: 'unconfirmed' };
  const result = await decryptMealPlanEvent(weekId, event, pubkey, { again });
  if (result.status !== 'ok' || result.readOnly) return { status: 'unconfirmed' };
  return { status: 'ok', plan: result.plan, createdAt: event.created_at ?? 0 };
}

/** What relays hold for one week, next to the version the caller has. */
export type PlanCheck =
  /** Not enough relays answered to know. */
  | { status: 'unavailable' }
  /** Nothing newer. It may even be missing: that alone never means it was deleted. */
  | { status: 'same' }
  | {
      status: 'newer';
      plan: MealPlan;
      version: ListVersion;
      /** A newer app made it: never write over it. */
      readOnly: boolean;
      /** Deleted on another device, so `plan` is empty. */
      deleted: boolean;
    }
  /** There's a newer one, but it couldn't be unlocked. */
  | { status: 'locked'; version: ListVersion };
/** During a turn nothing is unlocked: `open` does that afterwards. */
export type FoundPlan = { status: 'found'; open: () => Promise<PlanCheck> };

/**
 * Looks for a newer version of a week, and for its deletion, before it's saved or
 * deleted. `known`: date of the newest version known of, if that's later than `have`.
 * `seenDeletion`: date of the last deletion already taken in here.
 * `again`: the cook tapped Retry, so the signer may be asked once more.
 * `asked`: it's this tab's turn to save (`inTurn`), so a newer one isn't unlocked yet.
 */
export async function checkMealPlan(
  weekId: string,
  versions: { have: ListVersion; known: number; seenDeletion: number },
  silentRelays: SilentRelays,
  again?: AskAgain
): Promise<PlanCheck>;
export async function checkMealPlan(
  weekId: string,
  versions: { have: ListVersion; known: number; seenDeletion: number },
  silentRelays: SilentRelays,
  again: AskAgain | undefined,
  asked: Promise<void> | undefined
): Promise<PlanCheck | FoundPlan>;
export async function checkMealPlan(
  weekId: string,
  { have, known, seenDeletion }: { have: ListVersion; known: number; seenDeletion: number },
  silentRelays: SilentRelays,
  again?: AskAgain,
  asked?: Promise<void>
): Promise<PlanCheck | FoundPlan> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return { status: 'unavailable' };
  await ndkReady;
  const dTag = dTagForWeek(weekId);
  const { read, event } = await readBeforeSave(ndkInstance, pubkey, MEALPLAN_KIND, dTag, {
    deletions: true,
    asked
  });
  if (!silentRelays.goOn(read, !!again)) return { status: 'unavailable' };
  // Relays apply a deletion to every version up to its date. One of them may have missed it.
  const deletedAt = read.deletedAt.get(dTag) ?? 0;
  if (deletedAt > seenDeletion && deletedAt >= Math.max(event?.created_at ?? 0, have.at, known)) {
    return {
      status: 'newer',
      plan: createEmptyMealPlan(weekId),
      version: { at: deletedAt, id: '' },
      readOnly: false,
      deleted: true
    };
  }
  if (!event) return { status: 'same' };
  const version = { at: event.created_at ?? 0, id: event.id };
  if (!isNewerVersion(version, have)) return { status: 'same' };
  const open = async (): Promise<PlanCheck> => {
    const found = await decryptMealPlanEvent(weekId, event, pubkey, { again });
    return found.status === 'ok'
      ? { status: 'newer', plan: found.plan, version, readOnly: found.readOnly, deleted: false }
      : { status: 'locked', version };
  };
  return asked ? { status: 'found', open } : open();
}

/** The account can change while the signer is asking, or relays are. */
function checkAccount(event: NDKEvent, pubkey: string): void {
  if (event.pubkey !== pubkey || get(userPublickey) !== pubkey) {
    throw new Error('The signed-in account changed');
  }
}

/** Throws when no relay takes it. */
async function publish(event: NDKEvent, pubkey: string): Promise<void> {
  const writeRelays = await getOutboxRelays(pubkey);
  checkAccount(event, pubkey);
  if (writeRelays.length > 0) {
    await event.publish(NDKRelaySet.fromRelayUrls(writeRelays, get(ndk)));
  } else {
    await event.publish();
  }
}

/**
 * Encrypts and signs a week, and publishes nothing.
 * `pubkey`: whose week this is. Nothing is signed for anyone else.
 * `after`: date (seconds) of the version this replaces. The save is always dated
 * later, even if this device's clock is behind: relays keep the newest.
 *
 * NIP-46 durability caveat applies (contract doc): remote signers may
 * produce ciphertext a later session cannot decrypt; matching grocery,
 * we write anyway.
 */
export async function signMealPlan(
  plan: MealPlan,
  { pubkey, after }: { pubkey: string; after: number }
): Promise<NDKEvent> {
  if (!browser) throw new Error('Cannot save meal plan on server');
  const signedIn = get(userPublickey);
  if (!signedIn) throw new Error('Not logged in');
  if (pubkey !== signedIn) throw new Error('The signed-in account changed');
  const ndkInstance = get(ndk);
  if (!ndkInstance?.signer) throw new Error('No signer available. Please log in again.');
  await ndkReady;

  const now = Math.max(Math.floor(Date.now() / 1000), after + 1);
  const content = serializeMealPlan({
    ...plan,
    updatedAt: now,
    createdAt: plan.createdAt || now
  });
  const { ciphertext } = await encrypt(pubkey, content, 'nip44');
  // Signed out meanwhile: don't ask the signer for anything more.
  if (get(userPublickey) !== pubkey) throw new Error('The signed-in account changed');
  const event = new NDKEvent(ndkInstance);
  event.kind = MEALPLAN_KIND;
  event.content = ciphertext;
  // Contract: d + client tags ONLY — recipe coordinates stay inside
  // the encrypted payload.
  event.tags = [
    ['d', dTagForWeek(plan.week)],
    ['client', CLIENT_TAG_IDENTIFIER]
  ];
  event.created_at = now;
  await event.sign();
  checkAccount(event, pubkey);
  return event;
}

/** Publishes a save from `signMealPlan`. Throws when no relay takes it. */
export const publishMealPlan = publish;

/**
 * Deletes a week's plan via NIP-09 (kind 5). Throws when no relay takes it.
 * `at`: date (seconds) of the newest version the cook has seen, and the date the
 * deletion gets: relays apply it to every version up to then, and not to a newer one.
 */
export async function deleteMealPlan(
  weekId: string,
  { pubkey, at }: { pubkey: string; at: number }
): Promise<void> {
  const ndkInstance = get(ndk);
  if (!browser || !ndkInstance?.signer) throw new Error('No signer available');
  if (get(userPublickey) !== pubkey) throw new Error('The signed-in account changed');
  await ndkReady;
  const event = new NDKEvent(ndkInstance);
  event.kind = 5;
  event.content = 'Deleted meal plan';
  event.tags = [['a', `${MEALPLAN_KIND}:${pubkey}:${dTagForWeek(weekId)}`]];
  event.created_at = at;
  await event.sign();
  await publish(event, pubkey);
  tellTabs(event);
}

export { createEmptyMealPlan } from '$lib/mealplan/schema';
export type { MealPlan } from '$lib/mealplan/schema';
