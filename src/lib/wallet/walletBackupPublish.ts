/**
 * Saves and deletes wallet backups on the relays that a restore reads: the account's
 * own write relays and the app's.
 */
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { outboxKey, outboxRelayUrls } from '$lib/outboxRelays';
import { askRelay, forgetBackupSearch, newestBackups, type BackupEvent } from './walletBackupSearch';

/** Slow relays do store it: NDK's own 2.5s reported a failure for ones that had. */
const PUBLISH_TIMEOUT_MS = 8000;
const RECHECK_TIMEOUT_MS = 4000;

async function backupRelays(pubkey: string): Promise<string[]> {
  const { getCurrentRelays } = await import('$lib/nostr');
  const { discoverOwnWriteRelays } = await import('$lib/savedList');
  const own = await discoverOwnWriteRelays(pubkey).catch(() => null);
  return outboxRelayUrls(
    { own: own?.status === 'known' ? own.write : [], recipients: [], app: getCurrentRelays() },
    Infinity
  );
}

/** Publish a signed backup. It is saved once two relays have it; the others go on in the background. */
export async function saveBackup(event: NDKEvent, pubkey: string, ndk: NDK): Promise<void> {
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
  const { publishUntilAcked } = await import('$lib/savedList');
  const relaySet = NDKRelaySet.fromRelayUrls(await backupRelays(pubkey), ndk, true);
  try {
    await publishUntilAcked(event, relaySet, PUBLISH_TIMEOUT_MS);
  } finally {
    forgetBackupSearch(pubkey);
  }
}

export interface BackupDeletion {
  /** Relays that still hand out the backup. */
  left: number;
  /** Relays that didn't answer, so may still have it. */
  unanswered: number;
}

/**
 * Publish a signed deletion to every relay, then ask those that didn't confirm it
 * whether they still have the backup. Throws if none confirmed.
 */
export async function deleteBackup(
  event: NDKEvent,
  pubkey: string,
  ndk: NDK,
  dTag: string
): Promise<BackupDeletion> {
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
  const urls = await backupRelays(pubkey);
  const relaySet = NDKRelaySet.fromRelayUrls(urls, ndk, true);
  let confirmed: Set<string>;
  try {
    const relays = await event.publish(relaySet, PUBLISH_TIMEOUT_MS);
    confirmed = new Set([...relays].map((r) => outboxKey(r.url)));
  } catch (e) {
    console.warn('[Wallet Backup] No relay confirmed the deletion:', e);
    throw new Error("The backup couldn't be deleted: no relay confirmed it. Try again in a moment.");
  } finally {
    forgetBackupSearch(pubkey);
  }

  const result: BackupDeletion = { left: 0, unanswered: 0 };
  await Promise.all(
    urls
      .filter((u) => !confirmed.has(outboxKey(u)))
      .map(async (url) => {
        const found: BackupEvent[] = [];
        const filter = { kinds: [event.kind!], authors: [pubkey], '#d': [dTag] };
        const answered = await askRelay(url, [filter], (e) => found.push(e), RECHECK_TIMEOUT_MS);
        if (newestBackups(found, pubkey, (d) => d === dTag).length) result.left++;
        else if (!answered) result.unanswered++;
      })
  );
  return result;
}
