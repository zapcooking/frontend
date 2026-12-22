import { writable } from 'svelte/store';
import NDK, { NDKEvent, type NDKFilter } from '@nostr-dev-kit/ndk';

const HEX_ID_RE = /^[0-9a-f]{64}$/i;

/** Reactive set of event IDs currently pinned by the logged-in user (NIP-51 kind:10001). */
export const userPinnedNoteIds = writable<Set<string>>(new Set());

/**
 * Parse NIP-51 `kind:10001` pin list tags into an ordered deduplicated array of event IDs.
 */
export function parsePinnedNoteIds(tags: string[][] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (tag[0] !== 'e') continue;
    const id = (tag[1] || '').trim().toLowerCase();
    if (!HEX_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Build NIP-51 `kind:10001` tags from an ordered array of event IDs.
 */
export function buildPinnedNoteTags(eventIds: string[]): string[][] {
  const seen = new Set<string>();
  const tags: string[][] = [];
  for (const rawId of eventIds) {
    const id = rawId.trim().toLowerCase();
    if (!HEX_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    tags.push(['e', id]);
  }
  return tags;
}

/**
 * Fetch the latest NIP-51 `kind:10001` pinned note IDs for a given pubkey.
 */
export async function fetchPinnedNoteIds(
  ndk: NDK,
  pubkey: string,
  timeoutMs = 3000
): Promise<string[]> {
  if (!pubkey) return [];
  const filter: NDKFilter = {
    kinds: [10001 as number],
    authors: [pubkey],
    limit: 5
  };

  try {
    const events = await Promise.race([
      ndk.fetchEvents(filter),
      new Promise<Set<NDKEvent>>((resolve) =>
        setTimeout(() => resolve(new Set()), timeoutMs)
      )
    ]);

    let latest: NDKEvent | null = null;
    for (const ev of events) {
      if (!latest || (ev.created_at || 0) > (latest.created_at || 0)) {
        latest = ev;
      }
    }
    return latest ? parsePinnedNoteIds(latest.tags) : [];
  } catch {
    return [];
  }
}

/**
 * Publish an updated NIP-51 `kind:10001` pin list for the logged-in user.
 */
export async function publishPinnedNoteIds(
  ndk: NDK,
  eventIds: string[]
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to pin or unpin notes.');
  }
  const tags = buildPinnedNoteTags(eventIds);
  const ev = new NDKEvent(ndk);
  ev.kind = 10001;
  ev.content = '';
  ev.tags = tags;

  await ev.sign();
  await ev.publish();

  userPinnedNoteIds.set(new Set(tags.map((t) => t[1])));
  return ev;
}

/**
 * Toggle whether `eventId` is pinned in the signed-in user's NIP-51 `kind:10001` list.
 * Returns `true` if now pinned, `false` if unpinned.
 */
export async function togglePinNote(
  ndk: NDK,
  userPubkey: string,
  eventId: string
): Promise<boolean> {
  const normalizedId = eventId.trim().toLowerCase();
  const current = await fetchPinnedNoteIds(ndk, userPubkey);
  const exists = current.includes(normalizedId);
  const next = exists
    ? current.filter((id) => id !== normalizedId)
    : [normalizedId, ...current].slice(0, 10);

  await publishPinnedNoteIds(ndk, next);
  return !exists;
}
