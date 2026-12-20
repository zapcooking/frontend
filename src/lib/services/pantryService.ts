/**
 * Pantry Service
 *
 * Encrypted pantry storage on kind 30078 (NIP-78) with NIP-44
 * self-encryption. Independent of grocery lists and the frozen meal-plan
 * schema. One replaceable event per user (`d` = `pantry`).
 *
 * Ingredient names live only inside the encrypted payload — never as
 * plaintext tags.
 */

import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { ndk, userPublickey, ndkReady } from '$lib/nostr';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import {
  encrypt,
  decrypt,
  detectEncryptionMethod,
  type EncryptionMethod
} from '$lib/encryptionService';
import { getAuthManager } from '$lib/authManager';
import type { AskAgain } from '$lib/askAgain';
import { getOutboxRelays } from '$lib/relayListCache';
import { readOwnRecords } from '$lib/services/ownRecords';
import type { SilentRelays } from '$lib/services/silentRelays';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import {
  PANTRY_D_TAG,
  PANTRY_KIND,
  createEmptyPantry,
  serializePantry,
  validatePantryPayload,
  type Pantry
} from '$lib/pantry/schema';

export type PantryFetchResult =
  /** Still the version the caller has, so the signer wasn't asked to unlock it. */
  | { status: 'same' }
  | {
      status: 'ok';
      pantry: Pantry;
      readOnly: boolean;
      event: NDKEvent;
      encryptionMethod: EncryptionMethod;
    }
  | {
      status: 'decrypt-failed';
      event: NDKEvent;
      error: string;
    }
  /** Relays confirmed this account has no saved pantry. */
  | { status: 'empty' }
  /** Not enough relays answered to know. Never treat this as empty. */
  | { status: 'unavailable' };

/**
 * `beforeSave`: waits for every connected relay, and stops when one goes silent
 * or too few answer. It remembers the silent ones the cook has chosen to go on without.
 * `have`: id of the version the caller has.
 * `again`: the cook tapped Try again, so their signer may be asked once more.
 */
export async function fetchPantry({
  beforeSave,
  have,
  again
}: {
  beforeSave?: SilentRelays;
  have?: string;
  again?: AskAgain;
} = {}): Promise<PantryFetchResult> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!browser || !pubkey || !ndkInstance) {
    return { status: 'unavailable' };
  }

  await ndkReady;

  const read = await readOwnRecords(ndkInstance, pubkey, PANTRY_KIND, {
    dTags: [PANTRY_D_TAG],
    everyRelay: !!beforeSave
  });
  if (beforeSave && !beforeSave.goOn(read, !!again)) return { status: 'unavailable' };
  const event = read.events.find((e) => e.tags.some((t) => t[0] === 'd' && t[1] === PANTRY_D_TAG));
  if (event && event.id === have) return { status: 'same' };
  // A pantry that was found is used even when other relays didn't answer:
  // otherwise one dead relay on a cook's list could lock them out for good.
  if (event) return decryptPantryEvent(event, pubkey, again);
  return { status: beforeSave || read.complete ? 'empty' : 'unavailable' };
}

async function decryptPantryEvent(
  event: NDKEvent,
  pubkey: string,
  again?: AskAgain
): Promise<PantryFetchResult> {
  if (!event.content) {
    return { status: 'decrypt-failed', event, error: 'Event missing content' };
  }

  try {
    const method = detectEncryptionMethod(event.content);
    const plaintext = await decrypt(pubkey, event.content, method, { again });
    const payload = JSON.parse(plaintext);
    const validated = validatePantryPayload(payload);
    if (!validated) {
      return { status: 'decrypt-failed', event, error: 'Malformed pantry payload' };
    }
    return {
      status: 'ok',
      pantry: validated.pantry,
      readOnly: validated.readOnly,
      event,
      encryptionMethod: method
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[PantryService] Failed to decrypt/parse pantry:', {
      message,
      hasContent: !!event.content,
      contentLength: event.content?.length || 0
    });
    return { status: 'decrypt-failed', event, error: message };
  }
}

/** Whether signing asks the cook to approve: an extension or a remote signer, not a key held here. */
export function signerAsks(): boolean {
  const method = getAuthManager()?.getState().authMethod;
  return method === 'nip07' || method === 'nip46';
}

/**
 * Encrypts and signs, and publishes nothing.
 * `pubkey`: whose pantry this is. Nothing is signed for anyone else.
 * `after`: date (seconds) of the version this replaces; the save is dated later.
 */
export async function signPantry(
  pantry: Pantry,
  options: { pubkey: string; after: number }
): Promise<NDKEvent> {
  if (!browser) {
    throw new Error('Cannot save pantry on server');
  }

  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!pubkey) {
    throw new Error('Not logged in');
  }
  if (options.pubkey !== pubkey) {
    throw new Error('The signed-in account changed');
  }
  if (!ndkInstance?.signer) {
    throw new Error('No signer available. Please log in again.');
  }

  await ndkReady;

  const now = Math.max(Math.floor(Date.now() / 1000), options.after + 1);
  const pantryToSave: Pantry = {
    ...pantry,
    updatedAt: now,
    createdAt: pantry.createdAt || now
  };

  const { ciphertext } = await encrypt(pubkey, serializePantry(pantryToSave), 'nip44');
  const event = new NDKEvent(ndkInstance);
  event.kind = PANTRY_KIND;
  event.content = ciphertext;
  event.created_at = now;
  event.tags = [
    ['d', PANTRY_D_TAG],
    ['client', CLIENT_TAG_IDENTIFIER]
  ];

  await event.sign();
  checkAccount(event, pubkey);
  return event;
}

/** The account can change while the signer is asking, or relays are. */
function checkAccount(event: NDKEvent, pubkey: string): void {
  if (event.pubkey !== pubkey || get(userPublickey) !== pubkey) {
    throw new Error('The signed-in account changed');
  }
}

/** Publishes a save from `signPantry`. */
export async function publishPantry(event: NDKEvent, pubkey: string): Promise<void> {
  const writeRelays = await getOutboxRelays(pubkey);
  checkAccount(event, pubkey);
  if (writeRelays.length > 0) {
    await event.publish(NDKRelaySet.fromRelayUrls(writeRelays, get(ndk)));
  } else {
    await event.publish();
  }
}

export { createEmptyPantry };
export type { Pantry };
