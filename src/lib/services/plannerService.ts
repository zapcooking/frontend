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
import { readCurrent } from '$lib/services/relayRecheck';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import { dTagForWeek, weekIdFromDTag } from '$lib/mealplan/week';
import {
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

/** Optional checks for a save. Without them, saving works as it always has. */
export interface SaveOptions {
  /** Date the event later than this (seconds), so it always replaces that version. */
  after?: number;
  /** Refuse to save as any other account. */
  pubkey?: string;
}

/**
 * Save (create or replace) a week's meal plan.
 *
 * NIP-46 durability caveat applies (contract doc): remote signers may
 * produce ciphertext a later session cannot decrypt; matching grocery,
 * we write anyway.
 */
export async function saveMealPlan(plan: MealPlan, options?: SaveOptions): Promise<NDKEvent> {
  if (!browser) {
    throw new Error('Cannot save meal plan on server');
  }

  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!pubkey) {
    throw new Error('Not logged in');
  }
  if (options?.pubkey && options.pubkey !== pubkey) {
    throw new Error('The signed-in account changed');
  }

  if (!ndkInstance?.signer) {
    throw new Error('No signer available. Please log in again.');
  }

  await ndkReady;

  const now = Math.max(Math.floor(Date.now() / 1000), (options?.after ?? 0) + 1);
  const planToSave: MealPlan = {
    ...plan,
    updatedAt: now,
    createdAt: plan.createdAt || now
  };

  try {
    const { ciphertext } = await encrypt(pubkey, serializeMealPlan(planToSave), 'nip44');

    const event = new NDKEvent(ndkInstance);
    event.kind = MEALPLAN_KIND;
    event.content = ciphertext;
    // Contract: d + client tags ONLY — recipe coordinates stay inside
    // the encrypted payload.
    event.tags = [
      ['d', dTagForWeek(planToSave.week)],
      ['client', CLIENT_TAG_IDENTIFIER]
    ];
    if (options) event.created_at = now;

    await event.sign();
    if (options?.pubkey && event.pubkey !== options.pubkey) {
      throw new Error('The signed-in account changed');
    }

    const writeRelays = await getOutboxRelays(pubkey);

    console.log(
      '[PlannerService] Publishing meal plan...',
      writeRelays.length > 0 ? `(${writeRelays.length} outbox relays)` : '(default relays)'
    );

    if (writeRelays.length > 0) {
      const relaySet = NDKRelaySet.fromRelayUrls(writeRelays, ndkInstance);
      await event.publish(relaySet);
    } else {
      await event.publish();
    }

    console.log('[PlannerService] Meal plan saved successfully');
    return event;
  } catch (error) {
    console.error('[PlannerService] Failed to save meal plan:', error);
    throw error;
  }
}

/** Delete a week's plan via NIP-09 (kind 5). */
export async function deleteMealPlan(weekId: string, eventId?: string): Promise<NDKEvent | null> {
  if (!browser) {
    return null;
  }

  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!pubkey || !ndkInstance?.signer) {
    throw new Error('Not logged in or no signer available');
  }

  await ndkReady;

  try {
    const deleteEvent = new NDKEvent(ndkInstance);
    deleteEvent.kind = 5;
    deleteEvent.content = 'Deleted meal plan';
    deleteEvent.tags = [['a', `${MEALPLAN_KIND}:${pubkey}:${dTagForWeek(weekId)}`]];
    if (eventId) {
      deleteEvent.tags.push(['e', eventId]);
    }

    await deleteEvent.sign();

    const writeRelays = await getOutboxRelays(pubkey);
    if (writeRelays.length > 0) {
      const relaySet = NDKRelaySet.fromRelayUrls(writeRelays, ndkInstance);
      await deleteEvent.publish(relaySet);
    } else {
      await deleteEvent.publish();
    }

    console.log('[PlannerService] Meal plan deleted:', weekId);
    return deleteEvent;
  } catch (error) {
    console.error('[PlannerService] Failed to delete meal plan:', error);
    throw error;
  }
}

export { createEmptyMealPlan } from '$lib/mealplan/schema';
export type { MealPlan } from '$lib/mealplan/schema';
