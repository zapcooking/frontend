import NDK, { NDKEvent, type NDKFilter } from '@nostr-dev-kit/ndk';

export interface BookmarkFolder {
  /** `d` tag identifier for kind:30003 Bookmark Sets */
  id: string;
  title: string;
  description?: string;
  /** Bookmarked event IDs (`e` tags) */
  eventIds: string[];
  /** Bookmarked addressable coordinates (`a` tags) */
  addressTags: string[];
  updatedAt: number;
}

/**
 * Parse a NIP-51 `kind:30003` Bookmark Set event into a structured BookmarkFolder.
 */
export function parseBookmarkFolderEvent(
  event: Pick<NDKEvent, 'tags' | 'created_at'>
): BookmarkFolder | null {
  const tags = event.tags || [];
  const id = tags.find((t) => t[0] === 'd')?.[1]?.trim();
  if (!id) return null;

  const title =
    tags.find((t) => t[0] === 'title')?.[1]?.trim() ||
    tags.find((t) => t[0] === 'name')?.[1]?.trim() ||
    id;
  const description = tags.find((t) => t[0] === 'description')?.[1]?.trim() || undefined;

  const eventIds = Array.from(
    new Set(tags.filter((t) => t[0] === 'e' && t[1]).map((t) => t[1].trim()))
  );
  const addressTags = Array.from(
    new Set(tags.filter((t) => t[0] === 'a' && t[1]).map((t) => t[1].trim()))
  );

  return {
    id,
    title,
    description,
    eventIds,
    addressTags,
    updatedAt: event.created_at || 0
  };
}

/**
 * Build tags for a NIP-51 `kind:30003` Bookmark Set event.
 */
export function buildBookmarkFolderTags(folder: {
  id: string;
  title: string;
  description?: string;
  eventIds?: string[];
  addressTags?: string[];
}): string[][] {
  const tags: string[][] = [
    ['d', folder.id.trim()],
    ['title', folder.title.trim() || folder.id.trim()]
  ];
  if (folder.description && folder.description.trim()) {
    tags.push(['description', folder.description.trim()]);
  }
  const seenE = new Set<string>();
  for (const e of folder.eventIds || []) {
    const clean = e.trim();
    if (clean && !seenE.has(clean)) {
      seenE.add(clean);
      tags.push(['e', clean]);
    }
  }
  const seenA = new Set<string>();
  for (const a of folder.addressTags || []) {
    const clean = a.trim();
    if (clean && !seenA.has(clean)) {
      seenA.add(clean);
      tags.push(['a', clean]);
    }
  }
  return tags;
}

/**
 * Fetch all NIP-51 `kind:30003` Bookmark Folders for a user (deduped by newest `d` tag).
 */
export async function fetchBookmarkFolders(
  ndk: NDK,
  userPubkey: string,
  timeoutMs = 3500
): Promise<BookmarkFolder[]> {
  if (!userPubkey) return [];
  const filter: NDKFilter = {
    kinds: [30003 as number],
    authors: [userPubkey],
    limit: 50
  };

  try {
    const events = await Promise.race([
      ndk.fetchEvents(filter),
      new Promise<Set<NDKEvent>>((resolve) =>
        setTimeout(() => resolve(new Set()), timeoutMs)
      )
    ]);

    const byId = new Map<string, BookmarkFolder>();
    for (const ev of events) {
      const folder = parseBookmarkFolderEvent(ev);
      if (!folder) continue;
      const existing = byId.get(folder.id);
      if (!existing || folder.updatedAt > existing.updatedAt) {
        byId.set(folder.id, folder);
      }
    }

    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/**
 * Publish a NIP-51 `kind:30003` Bookmark Folder event.
 */
export async function saveBookmarkFolder(
  ndk: NDK,
  folder: {
    id: string;
    title: string;
    description?: string;
    eventIds?: string[];
    addressTags?: string[];
  }
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to manage bookmark folders.');
  }

  const event = new NDKEvent(ndk);
  event.kind = 30003;
  event.content = '';
  event.tags = buildBookmarkFolderTags(folder);

  await event.sign();
  await event.publish();
  return event;
}

/**
 * Sync a standard NIP-51 `kind:10003` default bookmark list event.
 */
export async function publishDefaultBookmarkList(
  ndk: NDK,
  eventIds: string[],
  addressTags: string[] = []
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to sync bookmarks.');
  }

  const tags: string[][] = [
    ...Array.from(new Set(eventIds.filter(Boolean))).map((id) => ['e', id]),
    ...Array.from(new Set(addressTags.filter(Boolean))).map((a) => ['a', a])
  ];

  const event = new NDKEvent(ndk);
  event.kind = 10003;
  event.content = '';
  event.tags = tags;

  await event.sign();
  await event.publish();
  return event;
}
