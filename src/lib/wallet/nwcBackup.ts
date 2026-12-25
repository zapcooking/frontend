/**
 * NWC Wallet Backup to Nostr Relays
 *
 * Backs up NWC connection strings to Nostr using NIP-78 (kind 30078)
 * with NIP-44 encryption (falls back to NIP-04).
 *
 * Supports both NIP-07 (browser extensions) and NIP-46 (remote signers like Amber).
 */

import { browser } from '$app/environment';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { assertStillSignedInAs } from '$lib/otherTabAccount';
import {
  hasEncryptionSupport as _hasEncryptionSupport,
  getBestEncryptionMethod,
  encrypt,
  decrypt,
  noteLegacyMigration,
  detectEncryptionMethod,
  getNostrBackupBlocker,
  describeNostrBackupBlocker,
  canDecryptSilently,
  type EncryptionMethod
} from '$lib/encryptionService';
import { isOver, type AskAgain } from '$lib/askAgain';
import { fingerprintWalletData } from './fingerprint';
import {
  NWC_BACKUP_D_TAG,
  NWC_BACKUP_EVENT_KIND,
  pickNwcBackups,
  searchWalletBackups,
  type BackupEvent,
  type NwcBackup
} from './walletBackupSearch';
import { DecryptTimeout, decryptBackup } from './backupDecrypt';
import { deleteBackup, saveBackup, type BackupDeletion } from './walletBackupPublish';

// Re-export from encryption service for backwards compatibility
export const hasEncryptionSupport = _hasEncryptionSupport;

/**
 * @deprecated Use hasEncryptionSupport() from encryptionService instead
 */
export function hasNip44Support(): boolean {
  return getBestEncryptionMethod() === 'nip44';
}

/**
 * @deprecated Use hasEncryptionSupport() from encryptionService instead
 */
export function hasNip04Support(): boolean {
  const method = getBestEncryptionMethod();
  return method === 'nip04' || method === 'nip44';
}

/**
 * Backup NWC connection string to Nostr relays.
 * Uses NIP-78 (kind 30078) replaceable events with NIP-44/NIP-04 encryption.
 * Works with both NIP-07 extensions and NIP-46 remote signers.
 * @param pubkey The user's Nostr public key.
 * @param nwcConnectionString The NWC connection string to backup.
 */
export async function backupNwcToNostr(pubkey: string, nwcConnectionString: string): Promise<any> {
  if (!browser) throw new Error('Backup can only be performed in browser');

  if (!nwcConnectionString) {
    throw new Error('No NWC connection string provided');
  }

  // Block sessions that can't encrypt to the user's real key, with a
  // session-specific reason (this also covers a missing local key or an
  // extension without encryption). Some NIP-46 remote signers may encrypt
  // under their session/auth key rather than the user's real identity key,
  // producing ciphertext that no future session can decrypt. Since we
  // can't reliably tell which remote signers behave this way, the
  // conservative default is to allow new backups only from nsec / passkey
  // / NIP-07 users.
  const backupBlocker = getNostrBackupBlocker();
  if (backupBlocker) {
    throw new Error(
      describeNostrBackupBlocker(backupBlocker, 'Save your NWC connection string manually')
    );
  }

  // Create the backup event (kind 30078 - NIP-78 application-specific data)
  const { ndk, ndkReady } = await import('$lib/nostr');
  const { NDKEvent } = await import('@nostr-dev-kit/ndk');
  const { get } = await import('svelte/store');

  await ndkReady;
  const ndkInstance = get(ndk);

  // Encrypt using the unified encryption service
  assertStillSignedInAs(pubkey);
  console.log('[NWC Backup] Encrypting connection string...');
  const { ciphertext: encryptedContent, method: encryptionMethod } = await encrypt(
    pubkey,
    nwcConnectionString
  );
  console.log('[NWC Backup] Encrypted with', encryptionMethod);
  assertStillSignedInAs(pubkey);

  // Create and sign using NDK (works with any signer type)
  const ndkEvent = new NDKEvent(ndkInstance);
  ndkEvent.kind = NWC_BACKUP_EVENT_KIND;
  ndkEvent.content = encryptedContent;
  ndkEvent.tags = [
    ['d', NWC_BACKUP_D_TAG],
    ['client', 'zap.cooking'],
    ['encryption', encryptionMethod || 'nip44']
  ];

  console.log('[NWC Backup] Signing backup event...');
  await ndkEvent.sign();

  console.log('[NWC Backup] Publishing backup to Nostr relays...');
  await saveBackup(ndkEvent, pubkey, ndkInstance);

  noteOurs(pubkey, ndkEvent, nwcConnectionString);
  console.log('[NWC Backup] NWC connection backed up to Nostr successfully');
  return ndkEvent.rawEvent();
}

/**
 * Restore NWC connection string from this app's own Nostr backup, at sign-in.
 * A tap on Restore uses restoreNwcFromAnyApp instead.
 * Fetches NIP-78 event and decrypts with NIP-44 or NIP-04.
 * @param pubkey The user's Nostr public key.
 * @returns The decrypted NWC connection string if found, null otherwise.
 */
export async function restoreNwcFromNostr(pubkey: string): Promise<string | null> {
  if (!browser) return null;

  console.log('[NWC Restore] Starting restore for pubkey:', pubkey.slice(0, 8) + '...');

  // Check that we have decryption support
  if (!hasEncryptionSupport()) {
    throw new Error(
      'No decryption method available. Please ensure you are logged in with a signer.'
    );
  }

  // Nobody to ask here whether a backup was deleted, so the slower relays get a moment
  // to say so. Not all the time they could take: the wallet is wanted at sign-in.
  const { events, complete } = await searchWalletBackups(pubkey).soon(
    (found) => pickOurs(found, pubkey),
    SIGN_IN_GRACE_MS
  );
  const [event] = pickOurs(events, pubkey);
  if (!event) {
    if (complete) return null;
    throw new Error('Nostr relays did not respond in time. Check your connection and try again.');
  }

  const { connection, saveAgain } = await openNwcBackup(pubkey, event, true);
  await saveAgain?.();
  return connection;
}

const SIGN_IN_GRACE_MS = 2000;
const pickOurs = (events: BackupEvent[], pubkey: string): BackupEvent[] =>
  pickNwcBackups(events, pubkey)
    .filter((b) => b.ours)
    .map((b) => b.event);

function backupMethod(event: BackupEvent): EncryptionMethod {
  const tagged = event.tags?.find((t: string[]) => t[0] === 'encryption')?.[1];
  return tagged === 'nip04' || tagged === 'nip44' ? tagged : detectEncryptionMethod(event.content);
}

/**
 * Open a backup and check that it holds a wallet connection. `ours`: saved by
 * this app, so it may be under a legacy key (#897). Then `saveAgain` republishes
 * it under the session key.
 */
async function openNwcBackup(
  pubkey: string,
  event: BackupEvent,
  ours: boolean,
  again?: AskAgain
): Promise<{ connection: string; saveAgain?: () => Promise<void> }> {
  const method = backupMethod(event);

  const { plaintext, source } = await decryptBackup(pubkey, event.content, method, {
    legacy: ours ? 'prompt' : 'off',
    again
  });

  if (!plaintext) {
    throw new Error('Failed to decrypt backup. Make sure you are using the same Nostr key.');
  }
  const connectionString = plaintext.trim();
  if (!/^(nostr\+walletconnect|nostrwalletconnect):/i.test(connectionString)) {
    throw new Error('Decrypted data does not appear to be a valid NWC connection string.');
  }

  if (ours) noteOurs(pubkey, event, connectionString);
  if (source === 'session') return { connection: connectionString };
  // Through the normal guarded path. Best effort — the restore stands
  // either way, and a blocked session (NIP-46) keeps the old backup.
  const saveAgain = async () => {
    try {
      await backupNwcToNostr(pubkey, connectionString);
      noteLegacyMigration('NWC backup', source);
    } catch (e) {
      console.warn('[NWC Restore] Legacy-encrypted backup not migrated:', (e as Error)?.message);
    }
  };
  return { connection: connectionString, saveAgain };
}

export interface RestoredNwc {
  connection: string;
  app: string;
  /** Every relay has answered, so this backup hasn't been deleted. */
  complete: boolean;
  /**
   * The search goes on: what the other relays said, once they have answered or run out
   * of time. `replaced`: one of them has a newer copy, which `newest` opens.
   */
  later?: Promise<'there' | 'deleted' | 'replaced' | 'unsure'>;
  newest?: () => Promise<RestoredNwc | null>;
  /** Not done if `wanted` says no by then: the wallet may be gone again. */
  saveAgain?: (wanted?: () => boolean) => Promise<void>;
}

/** Once a backup is found, how long the other relays get before the person is asked. */
const RESTORE_GRACE_MS = 1000;

/**
 * Restore a wallet connection backed up by this app, Sidecar or Wisp, for a tap
 * on Restore. A backup that can't be read is skipped for the next one, but a
 * decline, or no answer from the signer, ends it: nothing more is asked.
 * @returns The connection, the app that saved it, and whether every relay
 * answered, or null if there's none. When one hasn't, this backup may since have
 * been deleted, so ask before connecting it, or wait for `later`. Nothing is
 * published here: call `saveAgain`, if there is one, once the wallet is connected.
 * Any sooner, and a new copy could undo a deletion the person then confirms with
 * Cancel.
 * Throws if none was found and some relays couldn't be asked.
 */
export async function restoreNwcFromAnyApp(
  pubkey: string,
  again: AskAgain
): Promise<RestoredNwc | null> {
  if (!browser) return null;
  if (!_hasEncryptionSupport()) {
    throw new Error(
      'No decryption method available. Please ensure you are logged in with a signer.'
    );
  }

  const search = searchWalletBackups(pubkey);
  let finished = false;
  const done = search.done.then((found) => {
    finished = true;
    return found;
  });
  done.catch(() => {}); // awaited below, or by nobody
  await search.soon((found) => pickNwcBackups(found, pubkey).map((b) => b.event), RESTORE_GRACE_MS);

  const unreadable = new Set<BackupEvent>();
  let failure: unknown;
  const standing = (b: NwcBackup, events: BackupEvent[]) =>
    pickNwcBackups(events, pubkey).some((x) => x.event.content === b.event.content);
  const replaced = (b: NwcBackup, events: BackupEvent[]) =>
    pickNwcBackups(events, pubkey).some((x) => x.app === b.app);

  const best = async (): Promise<RestoredNwc | null> => {
    for (;;) {
      const { events } = search.soFar();
      const next = pickNwcBackups(events, pubkey).find((b) => !unreadable.has(b.event));
      if (!next) {
        if (finished) break;
        await done;
        continue;
      }
      let opened: Awaited<ReturnType<typeof openNwcBackup>>;
      try {
        opened = await openNwcBackup(pubkey, next.event, next.ours, again);
      } catch (e) {
        if (isOver(again) || e instanceof DecryptTimeout) throw e;
        console.warn(`[NWC Restore] Couldn't read the ${next.app} backup:`, (e as Error)?.message);
        failure ??= e;
        unreadable.add(next.event);
        continue;
      }
      // Deleted or replaced while the signer was asked.
      if (!standing(next, search.soFar().events)) continue;

      const { connection, saveAgain } = opened;
      const found: RestoredNwc = { connection, app: next.app, complete: search.soFar().complete };
      const publishAgain =
        saveAgain &&
        (async (wanted: () => boolean = () => true) => {
          if (wanted()) await saveAgain();
        });
      if (finished) return publishAgain ? { ...found, saveAgain: publishAgain } : found;
      const later = done.then(
        (all) => {
          if (standing(next, all.events)) return all.complete ? 'there' : 'unsure';
          return replaced(next, all.events) ? 'replaced' : 'deleted';
        },
        () => 'unsure' as const
      );
      return {
        ...found,
        later,
        newest: best,
        ...(publishAgain && {
          saveAgain: async (wanted?: () => boolean) => {
            const said = await later;
            if (said === 'there' || said === 'unsure') await publishAgain(wanted);
          }
        })
      };
    }
    if (failure) throw failure;
    if (!search.soFar().complete) {
      throw new Error("No backup found yet, but some relays didn't answer. Try again in a moment.");
    }
    return null;
  };
  return best();
}

/**
 * Is THIS connection in one of the account's backups, whichever app saved it?
 * Restoring reads them all, so any of them counts.
 *
 * Null means "can't tell", and callers shouldn't nag then: no relay answered, or
 * there is a backup but reading it would make the signer prompt. Only sessions
 * holding their key (nsec / passkey vault) can compare without a prompt.
 */
export async function isNwcConnectionBackedUp(
  pubkey: string,
  connectionUrl: string
): Promise<boolean | null> {
  if (!browser) return null;

  const { events, answered } = await searchWalletBackups(pubkey).done;
  const backups = pickNwcBackups(events, pubkey);
  if (backups.length === 0) return answered ? false : null;
  if (!canDecryptSilently()) return null;

  let unread = false;
  for (const { event } of backups) {
    try {
      const saved = await decrypt(pubkey, event.content, backupMethod(event));
      if (saved?.trim() === connectionUrl.trim()) return true;
    } catch {
      unread = true;
    }
  }
  return unread ? null : false;
}

/** This app keeps one NWC backup per account. Which connection it held when last opened or saved
 * here, by fingerprint, so an extension needn't be asked again. A session that holds its key can
 * read the backup instead, and keeps nothing here. */
const OURS_KEY = 'zapcooking_nwc_backup_of_';
function noteOurs(pubkey: string, event: { created_at?: number }, connection: string): void {
  if (canDecryptSilently()) return;
  try {
    const of = fingerprintWalletData(connection.trim());
    localStorage.setItem(OURS_KEY + pubkey, `${event.created_at} ${of}`);
  } catch {
    /* storage full or blocked: it can't be told then */
  }
}

/** Does this app's own backup hold THIS connection? Null when it can't tell without a prompt. */
export async function isOurNwcBackupOf(pubkey: string, connection: string): Promise<boolean | null> {
  const { events } = await searchWalletBackups(pubkey).done;
  const [event] = pickOurs(events, pubkey);
  if (!event) return false;
  try {
    const [at, of] = (localStorage.getItem(OURS_KEY + pubkey) ?? '').split(' ');
    if (at === String(event.created_at)) return of === fingerprintWalletData(connection.trim());
    if (!canDecryptSilently()) return null;
    const saved = await decrypt(pubkey, event.content, backupMethod(event));
    return saved ? saved.trim() === connection.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Is there a backup to restore, from any app? Null when none was found but some
 * relays couldn't be asked. Reads only what's public, so the signer isn't asked.
 */
export async function hasNwcBackupInNostr(pubkey: string): Promise<boolean | null> {
  if (!browser) return false;

  try {
    const pick = (found: BackupEvent[]) => pickNwcBackups(found, pubkey).map((b) => b.event);
    const { events, complete } = await searchWalletBackups(pubkey).soon(pick, 1000);
    return pick(events).length > 0 || (complete ? false : null);
  } catch (error) {
    console.warn('[NWC Backup] Failed to check backup status:', error);
    return null;
  }
}

/**
 * Check if an NWC backup exists on Nostr relays.
 * @param pubkey The user's Nostr public key.
 * @returns True if a backup exists, false otherwise.
 */
export async function hasNwcBackupOnNostr(pubkey: string): Promise<boolean> {
  if (!browser) return false;

  try {
    const { ndk, ndkReady } = await import('$lib/nostr');
    const { get } = await import('svelte/store');

    await ndkReady;
    const ndkInstance = get(ndk);

    const filter = {
      kinds: [NWC_BACKUP_EVENT_KIND],
      authors: [pubkey],
      '#d': [NWC_BACKUP_D_TAG]
    };

    // Same deadline as the restore path — an unbounded fetchEvents can hang
    // forever when a relay never connects, and a try/catch cannot rescue a
    // promise that never settles.
    const events = await Promise.race([
      ndkInstance.fetchEvents(filter, { closeOnEose: true }),
      new Promise<Set<NDKEvent>>((resolve) => setTimeout(() => resolve(new Set()), 10000))
    ]);
    return events && events.size > 0;
  } catch (e) {
    console.error('[NWC Backup] Error checking for backup:', e);
    return false;
  }
}

/**
 * Relay backup status result
 */
export interface RelayBackupStatus {
  relay: string;
  hasBackup: boolean;
  timestamp?: number;
  error?: string;
}

/**
 * Check which relays have a backup of the NWC connection.
 * Queries each relay individually to determine backup status.
 * @param pubkey The user's Nostr public key.
 * @returns Array of relay backup statuses.
 */
export async function checkRelayBackups(pubkey: string): Promise<RelayBackupStatus[]> {
  if (!browser) return [];

  const { ndk, ndkReady, relays } = await import('$lib/nostr');
  const { standardRelays } = await import('$lib/consts');
  const { get } = await import('svelte/store');
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');

  await ndkReady;
  const ndkInstance = get(ndk);

  // Use the user's explicitly configured relays (from localStorage or defaults)
  const relaysToCheck: string[] = Array.isArray(relays)
    ? relays.filter((r: unknown): r is string => typeof r === 'string')
    : standardRelays;

  if (relaysToCheck.length === 0) {
    console.warn('[NWC Backup] No relays configured');
    return [];
  }

  console.log(`[NWC Backup] Checking backup status on ${relaysToCheck.length} relays...`);

  // Query each relay individually in parallel
  const checkPromises = relaysToCheck.map(async (relayUrl): Promise<RelayBackupStatus> => {
    try {
      // Create a filter for the backup event
      const filter = {
        kinds: [NWC_BACKUP_EVENT_KIND],
        authors: [pubkey],
        '#d': [NWC_BACKUP_D_TAG]
      };

      // Create a relay set for this specific relay
      const relaySet = NDKRelaySet.fromRelayUrls([relayUrl], ndkInstance, true);

      // Fetch from this specific relay with timeout
      const events = await Promise.race([
        ndkInstance.fetchEvents(filter, { closeOnEose: true }, relaySet),
        new Promise<Set<any>>((resolve) => setTimeout(() => resolve(new Set()), 8000))
      ]);

      if (events && events.size > 0) {
        // Get the most recent event
        let latestEvent: any = null;
        for (const event of events) {
          if (!latestEvent || event.created_at! > latestEvent.created_at!) {
            latestEvent = event;
          }
        }

        return {
          relay: relayUrl,
          hasBackup: true,
          timestamp: latestEvent?.created_at ? latestEvent.created_at * 1000 : undefined
        };
      } else {
        return {
          relay: relayUrl,
          hasBackup: false
        };
      }
    } catch (error) {
      console.warn(`[NWC Backup] Failed to check backup on ${relayUrl}: ${String(error)}`);
      return {
        relay: relayUrl,
        hasBackup: false,
        error: 'Connection failed'
      };
    }
  });

  const results = await Promise.all(checkPromises);
  const backupCount = results.filter((r) => r.hasBackup).length;
  console.log(`[NWC Backup] Found backups on ${backupCount} of ${results.length} relays`);

  return results;
}

/**
 * Delete NWC wallet backup from Nostr relays.
 * Publishes an empty replaceable event to overwrite the backup (more reliable than NIP-09).
 * @param pubkey The user's Nostr public key.
 */
export async function deleteBackupFromNostr(pubkey: string): Promise<BackupDeletion> {
  if (!browser) throw new Error('Backup deletion can only be performed in browser');

  const { ndk, ndkReady } = await import('$lib/nostr');
  const { NDKEvent } = await import('@nostr-dev-kit/ndk');
  const { get } = await import('svelte/store');

  await ndkReady;
  const ndkInstance = get(ndk);

  console.log('[NWC Backup] Deleting backup by publishing empty replacement...');

  // Create an empty replaceable event with the same d-tag to overwrite the backup
  // This is more reliable than NIP-09 deletion since relays must replace the old event
  const ndkEvent = new NDKEvent(ndkInstance);
  ndkEvent.kind = NWC_BACKUP_EVENT_KIND;
  ndkEvent.content = ''; // Empty content - no backup data
  ndkEvent.tags = [
    ['d', NWC_BACKUP_D_TAG],
    ['deleted', 'true']
  ];

  // Sign using NDK (works with any signer type)
  console.log('[NWC Backup] Signing empty backup event...');
  await ndkEvent.sign();

  console.log('[NWC Backup] Publishing empty backup to overwrite existing...');
  return deleteBackup(ndkEvent, pubkey, ndkInstance, NWC_BACKUP_D_TAG);
}
