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
import { getOutboxRelays } from '$lib/relayListCache';
import { readOwnRecords } from '$lib/services/ownRecords';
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

export async function fetchPantry(): Promise<PantryFetchResult> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!browser || !pubkey || !ndkInstance) {
    return { status: 'unavailable' };
  }

  await ndkReady;

  const { events, complete } = await readOwnRecords(ndkInstance, pubkey, PANTRY_KIND, {
    dTags: [PANTRY_D_TAG]
  });
  const event = events.find((e) => e.tags.some((t) => t[0] === 'd' && t[1] === PANTRY_D_TAG));
  // A pantry that was found is used even when other relays didn't answer:
  // otherwise one dead relay on a cook's list could lock them out for good.
  if (event) return decryptPantryEvent(event, pubkey);
  return { status: complete ? 'empty' : 'unavailable' };
}

async function decryptPantryEvent(event: NDKEvent, pubkey: string): Promise<PantryFetchResult> {
  if (!event.content) {
    return { status: 'decrypt-failed', event, error: 'Event missing content' };
  }

  try {
    const method = detectEncryptionMethod(event.content);
    const plaintext = await decrypt(pubkey, event.content, method);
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

/**
 * `pubkey`: whose pantry this is. Nothing is published for anyone else.
 * `after`: date (seconds) of the version this replaces; the save is dated later.
 */
export async function savePantry(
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

  try {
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
    // The account can change while the signer is asking.
    if (event.pubkey !== pubkey || get(userPublickey) !== pubkey) {
      throw new Error('The signed-in account changed');
    }

    const writeRelays = await getOutboxRelays(pubkey);
    console.log(
      '[PantryService] Publishing pantry...',
      writeRelays.length > 0 ? `(${writeRelays.length} outbox relays)` : '(default relays)'
    );

    if (writeRelays.length > 0) {
      const relaySet = NDKRelaySet.fromRelayUrls(writeRelays, ndkInstance);
      await event.publish(relaySet);
    } else {
      await event.publish();
    }

    console.log('[PantryService] Pantry saved successfully');
    return event;
  } catch (error) {
    console.error('[PantryService] Failed to save pantry:', error);
    throw error;
  }
}

export { createEmptyPantry };
export type { Pantry };
