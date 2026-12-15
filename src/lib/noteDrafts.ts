import { browser } from '$app/environment';
import NDK, { NDKEvent, type NDKFilter } from '@nostr-dev-kit/ndk';

export interface ShortNoteDraft {
  id: string;
  /** Single note or multi-post thread segments */
  posts: string[];
  updatedAt: number;
  encrypted?: boolean;
}

const LOCAL_DRAFTS_KEY = 'zc_short_note_drafts_v1';

/**
 * Build NIP-10 `e` and `p` tags for a sequential post in a self-authored thread.
 * Post 0 is the root (no `e` tags). Post 1 tags Post 0 as `root`.
 * Post N (N >= 2) tags Post 0 as `root` and Post N-1 as `reply`.
 */
export function buildThreadReplyTags(
  rootEventId: string,
  previousEventId: string,
  authorPubkey?: string,
  relayHint = ''
): string[][] {
  const tags: string[][] = [];
  if (rootEventId === previousEventId) {
    tags.push(['e', rootEventId, relayHint, 'root']);
  } else {
    tags.push(['e', rootEventId, relayHint, 'root']);
    tags.push(['e', previousEventId, relayHint, 'reply']);
  }
  if (authorPubkey) {
    tags.push(['p', authorPubkey]);
  }
  return tags;
}

function readLocalDrafts(): ShortNoteDraft[] {
  if (!browser) return [];
  try {
    const raw = localStorage.getItem(LOCAL_DRAFTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (d): d is ShortNoteDraft =>
          d &&
          typeof d.id === 'string' &&
          Array.isArray(d.posts) &&
          d.posts.every((p: unknown) => typeof p === 'string')
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function writeLocalDrafts(drafts: ShortNoteDraft[]): void {
  if (!browser) return;
  try {
    localStorage.setItem(LOCAL_DRAFTS_KEY, JSON.stringify(drafts.slice(0, 25)));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Save a short-note or thread draft locally and, when signed in with a NIP-44
 * capable signer, publish an encrypted NIP-37 `kind:31234` draft event to relays.
 */
export async function saveNoteDraft(
  ndk: NDK | null,
  userPubkey: string,
  draft: Omit<ShortNoteDraft, 'updatedAt'> & { updatedAt?: number }
): Promise<ShortNoteDraft> {
  const item: ShortNoteDraft = {
    id: draft.id || `note-${Date.now()}`,
    posts: draft.posts.map((p) => p),
    updatedAt: draft.updatedAt ?? Math.floor(Date.now() / 1000)
  };

  // Always persist locally first for instant reliability
  const existing = readLocalDrafts().filter((d) => d.id !== item.id);
  writeLocalDrafts([item, ...existing]);

  // Best-effort NIP-37 kind:31234 encrypted sync to relays
  if (ndk && ndk.signer && userPubkey) {
    try {
      const signerAny = ndk.signer as unknown as {
        nip44Encrypt?: (user: unknown, value: string) => Promise<string>;
      };
      const payload = JSON.stringify({
        kind: 1,
        content: item.posts[0] ?? '',
        posts: item.posts,
        updatedAt: item.updatedAt
      });

      let content = payload;
      let encrypted = false;

      if (typeof signerAny.nip44Encrypt === 'function') {
        const selfUser = ndk.getUser({ pubkey: userPubkey });
        content = await signerAny.nip44Encrypt(selfUser, payload);
        encrypted = true;
      }

      if (encrypted) {
        const event = new NDKEvent(ndk);
        event.kind = 31234;
        event.content = content;
        event.tags = [
          ['d', item.id],
          ['k', '1']
        ];
        await event.sign();
        await event.publish();
        item.encrypted = true;
      }
    } catch {
      // Local draft is already saved; relay NIP-37 sync is best-effort
    }
  }

  return item;
}

/**
 * Load short-note drafts from localStorage and merge with encrypted NIP-37
 * `kind:31234` drafts from connected relays (when signer supports NIP-44).
 */
export async function loadNoteDrafts(
  ndk: NDK | null,
  userPubkey: string,
  timeoutMs = 3000
): Promise<ShortNoteDraft[]> {
  const merged = new Map<string, ShortNoteDraft>();
  for (const local of readLocalDrafts()) {
    merged.set(local.id, local);
  }

  if (ndk && ndk.signer && userPubkey) {
    const signerAny = ndk.signer as unknown as {
      nip44Decrypt?: (user: unknown, value: string) => Promise<string>;
    };
    if (typeof signerAny.nip44Decrypt === 'function') {
      try {
        const filter: NDKFilter = {
          kinds: [31234 as number],
          authors: [userPubkey],
          '#k': ['1'],
          limit: 25
        };
        const events = await Promise.race([
          ndk.fetchEvents(filter),
          new Promise<Set<NDKEvent>>((resolve) =>
            setTimeout(() => resolve(new Set()), timeoutMs)
          )
        ]);
        const selfUser = ndk.getUser({ pubkey: userPubkey });
        for (const ev of events) {
          const dTag = ev.tags.find((t) => t[0] === 'd')?.[1];
          if (!dTag || !ev.content) continue;
          try {
            const decrypted = await signerAny.nip44Decrypt(selfUser, ev.content);
            const parsed = JSON.parse(decrypted);
            const posts: string[] = Array.isArray(parsed.posts)
              ? parsed.posts.filter((p: unknown) => typeof p === 'string')
              : typeof parsed.content === 'string'
                ? [parsed.content]
                : [];
            if (posts.length === 0 || posts.every((p) => !p.trim())) continue;

            const updatedAt = ev.created_at || parsed.updatedAt || 0;
            const prev = merged.get(dTag);
            if (!prev || updatedAt > prev.updatedAt) {
              merged.set(dTag, { id: dTag, posts, updatedAt, encrypted: true });
            }
          } catch {
            // Skip drafts that cannot be decrypted by the current signer
          }
        }
      } catch {
        // Ignore relay fetch failures; local drafts are still returned
      }
    }
  }

  return Array.from(merged.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Delete a draft locally and publish an empty NIP-37 replacement event if signed in.
 */
export async function deleteNoteDraft(
  ndk: NDK | null,
  userPubkey: string,
  draftId: string
): Promise<void> {
  const remaining = readLocalDrafts().filter((d) => d.id !== draftId);
  writeLocalDrafts(remaining);

  if (ndk && ndk.signer && userPubkey) {
    try {
      const event = new NDKEvent(ndk);
      event.kind = 31234;
      event.content = '';
      event.tags = [
        ['d', draftId],
        ['k', '1']
      ];
      await event.sign();
      await event.publish();
    } catch {
      // Best-effort relay tombstone
    }
  }
}
