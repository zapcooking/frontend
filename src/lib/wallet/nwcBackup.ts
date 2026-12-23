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
  decryptWithSource,
  noteLegacyMigration,
  detectEncryptionMethod,
  getNostrBackupBlocker,
  describeNostrBackupBlocker,
  canDecryptSilently,
  type EncryptionMethod
} from '$lib/encryptionService';
import { isOver, type AskAgain } from '$lib/askAgain';
import {
  NWC_BACKUP_D_TAG,
  NWC_BACKUP_EVENT_KIND,
  findNwcBackups,
  type BackupEvent
} from './nwcBackupSearch';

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
  await ndkEvent.publish();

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

  // Fetch backup event from relays using NDK
  const { ndk, ndkReady } = await import('$lib/nostr');
  const { get } = await import('svelte/store');

  console.log('[NWC Restore] Waiting for NDK ready...');
  await ndkReady;
  const ndkInstance = get(ndk);
  console.log('[NWC Restore] NDK ready, connected relays:', ndkInstance.pool?.relays?.size || 0);

  // Query for the backup event
  const filter = {
    kinds: [NWC_BACKUP_EVENT_KIND],
    authors: [pubkey],
    '#d': [NWC_BACKUP_D_TAG]
  };
  console.log('[NWC Restore] Fetching with filter:', JSON.stringify(filter));

  // Fetch with a hard deadline. ndkReady resolves even when every relay
  // failed to connect, and fetchEvents then waits for EOSE from relays
  // that may never connect — without a race the promise never settles and
  // the restore button spins forever with no error.
  const FETCH_TIMEOUT_MS = 10000;
  const fetchStart = Date.now();
  const events = await Promise.race([
    ndkInstance.fetchEvents(filter, { closeOnEose: true }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              'Nostr relays did not respond in time. Check your connection and try again.'
            )
          ),
        FETCH_TIMEOUT_MS
      )
    )
  ]);
  console.log(
    '[NWC Restore] Fetch completed in',
    Date.now() - fetchStart,
    'ms, found',
    events?.size || 0,
    'events'
  );

  if (!events || events.size === 0) {
    console.log('[NWC Restore] No backup found on Nostr relays');
    return null;
  }

  // Get the most recent backup
  let latestEvent: any = null;
  for (const event of events) {
    if (!latestEvent || event.created_at! > latestEvent.created_at!) {
      latestEvent = event;
    }
  }

  console.log('[NWC Restore] Latest event:', {
    id: latestEvent?.id?.slice(0, 8),
    created_at: latestEvent?.created_at,
    contentLength: latestEvent?.content?.length,
    tags: latestEvent?.tags
  });

  if (!latestEvent || !latestEvent.content) {
    console.warn('[NWC Restore] Backup event found but has no content');
    return null;
  }

  return openNwcBackup(pubkey, latestEvent, true);
}

/** The signer didn't answer in time. */
class DecryptTimeout extends Error {}

const DECRYPT_TIMEOUT = 15000;

/**
 * Open a backup and check that it holds a wallet connection. `ours`: saved by
 * this app, so it may be under a legacy key and is then saved again.
 */
async function openNwcBackup(
  pubkey: string,
  event: BackupEvent,
  ours: boolean,
  again?: AskAgain
): Promise<string> {
  const tagged = event.tags?.find((t: string[]) => t[0] === 'encryption')?.[1];
  const method: EncryptionMethod =
    tagged === 'nip04' || tagged === 'nip44' ? tagged : detectEncryptionMethod(event.content);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const { plaintext, source } = await Promise.race([
    decryptWithSource(pubkey, event.content, method, { legacy: ours ? 'prompt' : 'off', again }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new DecryptTimeout(
              'Decryption timed out. Please approve the request in your signer app.'
            )
          ),
        DECRYPT_TIMEOUT
      );
    })
  ]).finally(() => clearTimeout(timer));

  if (!plaintext) {
    throw new Error('Failed to decrypt backup. Make sure you are using the same Nostr key.');
  }
  const connectionString = plaintext.trim();
  if (!/^(nostr\+walletconnect|nostrwalletconnect):/i.test(connectionString)) {
    throw new Error('Decrypted data does not appear to be a valid NWC connection string.');
  }

  // Encrypted under a legacy key (#897): republish under the session key
  // through the normal guarded path. Best effort — the restore stands
  // either way, and a blocked session (NIP-46) keeps the old backup.
  if (source !== 'session') {
    try {
      await backupNwcToNostr(pubkey, connectionString);
      noteLegacyMigration('NWC backup', source);
    } catch (e) {
      console.warn('[NWC Restore] Legacy-encrypted backup not migrated:', (e as Error)?.message);
    }
  }
  return connectionString;
}

/**
 * Restore a wallet connection backed up by this app, Sidecar or Wisp, for a tap
 * on Restore. A backup that can't be read is skipped for the next one, but a
 * decline, or no answer from the signer, ends it: nothing more is asked.
 * @returns The connection and the app that saved it, or null if there's none.
 * Throws if none was found and some relays couldn't be asked.
 */
export async function restoreNwcFromAnyApp(
  pubkey: string,
  again: AskAgain
): Promise<{ connection: string; app: string } | null> {
  if (!browser) return null;
  if (!_hasEncryptionSupport()) {
    throw new Error(
      'No decryption method available. Please ensure you are logged in with a signer.'
    );
  }

  const { backups, complete } = await findNwcBackups(pubkey);
  let failure: unknown;
  for (const { event, app, ours } of backups) {
    try {
      return { connection: await openNwcBackup(pubkey, event, ours, again), app };
    } catch (e) {
      if (isOver(again) || e instanceof DecryptTimeout) throw e;
      console.warn(`[NWC Restore] Couldn't read the ${app} backup:`, (e as Error)?.message);
      failure ??= e;
    }
  }
  if (failure) throw failure;
  if (!complete) {
    throw new Error("No backup found yet, but some relays didn't answer. Try again in a moment.");
  }
  return null;
}

/**
 * Check whether THIS connection string is the one held in the user's NWC
 * Nostr backup (the backup is a single replaceable event, so it can hold
 * at most one connection).
 *
 * Returns false when no backup exists (EOSE from the relays settles this
 * fast). When a backup exists, an exact comparison is only possible
 * without a signer prompt for local-key sessions (nsec / passkey vault) —
 * for NIP-07 sessions this returns null ("unknown") instead of popping
 * the extension's decrypt dialog, and callers should treat null as
 * "assume backed up" rather than nag. Unreachable relays also return
 * null, so a flaky network never produces a false "missing".
 */
export async function isNwcConnectionBackedUp(
  pubkey: string,
  connectionUrl: string
): Promise<boolean | null> {
  if (!browser) return null;

  const { ndk, ndkReady } = await import('$lib/nostr');
  const { get } = await import('svelte/store');

  await ndkReady;
  const ndkInstance = get(ndk);

  const filter = {
    kinds: [NWC_BACKUP_EVENT_KIND],
    authors: [pubkey],
    '#d': [NWC_BACKUP_D_TAG]
  };

  // Live subscription: resolve on the first matching event, on EOSE
  // (every relay that got the REQ has answered — a fast, definite "no
  // backup" instead of burning the deadline), or on the deadline, which
  // means the relays were unreachable — "unknown", not "missing", so a
  // flaky network never triggers a false callout.
  const backupEvent = await new Promise<NDKEvent | null | 'deadline'>((resolve) => {
    const sub = ndkInstance.subscribe(filter, { closeOnEose: false });
    let settled = false;
    const timer = setTimeout(() => finish('deadline'), 10000);
    const finish = (value: NDKEvent | null | 'deadline') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sub.stop();
      resolve(value);
    };

    sub.on('event', (event: NDKEvent) => {
      // Ignore delete markers (empty replacements published to overwrite
      // a backup).
      if (!event.content) return;
      finish(event);
    });

    sub.on('eose', () => finish(null));
  });

  if (backupEvent === 'deadline') return null;
  if (!backupEvent) return false;

  if (!canDecryptSilently()) return null;

  try {
    const encryptionTag = backupEvent.tags?.find((t: string[]) => t[0] === 'encryption');
    let encryptionMethod: EncryptionMethod;
    if (encryptionTag?.[1] === 'nip04' || encryptionTag?.[1] === 'nip44') {
      encryptionMethod = encryptionTag[1] as EncryptionMethod;
    } else {
      encryptionMethod = detectEncryptionMethod(backupEvent.content);
    }

    const backedUpString = await decrypt(
      pubkey,
      backupEvent.content as string,
      encryptionMethod
    );
    return backedUpString?.trim() === connectionUrl.trim();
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
    const { backups, complete } = await findNwcBackups(pubkey, { graceMs: 1000 });
    return backups.length > 0 || (complete ? false : null);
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
export async function deleteBackupFromNostr(pubkey: string): Promise<void> {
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
  await ndkEvent.publish();

  console.log('[NWC Backup] Backup deleted (replaced with empty event)');
}
