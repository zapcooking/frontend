import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { get } from 'svelte/store';
import { ndk, ensureNdkConnected } from '$lib/nostr';
import { MUTE_LIST, fetchMuteListStrict, muteCryptoFor, type MuteListFetch } from '$lib/muteToggle';
import { editOwnList } from '$lib/ownListEdit';
import { applyEditorChanges } from '$lib/muteListEdit';
import { decrypt, detectEncryptionMethod } from '$lib/encryptionService';

// Mute-list types and the pure checks that read them live in `muteFilter.ts`
// so they stay importable outside the browser (see that file). Re-exported
// here so existing `$lib/mutableIntegration` imports are unchanged.
export * from '$lib/muteFilter';
import type { MuteList, MutedPubkey, MutedWord, MutedTag, MutedThread } from '$lib/muteFilter';

/**
 * Fetch user's mute list (kind:10000) from relays, keeping the strict
 * fetch's three-way answer: a confirmed absence is cacheable, but
 * "unavailable" (no relays answered) is not — a caller that caches it
 * would hide the member's mutes for the cache window.
 */
export async function fetchMuteListWithStatus(pubkey: string): Promise<MuteListFetch> {
  const ndkInstance = get(ndk);
  if (!ndkInstance || !pubkey) return { status: 'unavailable' };

  try {
    // On a cold load this runs before the pool has a connected relay; an
    // author-filtered request then gets no relay at all ("No relays found
    // for filter") and never resolves. Wait for the connection, and ask the
    // pool relays explicitly with a timeout ($lib/muteToggle).
    await ensureNdkConnected();
    return await fetchMuteListStrict(ndkInstance, pubkey);
  } catch (error) {
    console.error('Failed to fetch mute list:', error);
    return { status: 'unavailable' };
  }
}

/**
 * Parse mute list event - extracts both public tags and private encrypted content
 */
export async function parseMuteListEvent(event: NDKEvent): Promise<MuteList> {
  const muteList: MuteList = {
    pubkeys: [],
    words: [],
    tags: [],
    threads: []
  };

  // Parse public mutes from tags
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;

    const [tagType, value, reason] = tag;

    switch (tagType) {
      case 'p':
        muteList.pubkeys.push({
          type: 'pubkey',
          value,
          reason,
          private: false
        });
        break;
      case 'word':
        muteList.words.push({
          type: 'word',
          value,
          reason,
          private: false
        });
        break;
      case 't':
        muteList.tags.push({
          type: 'tag',
          value,
          reason,
          private: false
        });
        break;
      case 'e':
        muteList.threads.push({
          type: 'thread',
          value,
          reason,
          private: false
        });
        break;
    }
  }

  // Parse private mutes from encrypted content
  // Try NIP-44 first (used by Wisp/zap.cooking Android), fall back to NIP-04 (legacy)
  if (event.content && event.content.trim()) {
    try {
      const authorPubkey = event.author?.hexpubkey || event.pubkey;
      let decrypted: string | null = null;

      try {
        const method = detectEncryptionMethod(event.content);
        decrypted = await decrypt(authorPubkey, event.content, method);
      } catch {
        // decrypt() handles all signer types; failure means key unavailable or denied
        console.warn(
          '[MuteList] Private mute content present but not decryptable on this device — private mutes will be missing'
        );
      }

      if (!decrypted) {
        muteList.unreadable = true;
      } else {
        const privateData = JSON.parse(decrypted);

        if (Array.isArray(privateData)) {
          // NIP-51 standard: array of tag arrays [["p","hex"],["word","bad"],...]
          for (const tag of privateData) {
            if (!Array.isArray(tag) || tag.length < 2) continue;
            const [tagType, value, reason] = tag;
            switch (tagType) {
              case 'p':
                muteList.pubkeys.push({ type: 'pubkey', value, reason, private: true });
                break;
              case 'word':
                muteList.words.push({ type: 'word', value, reason, private: true });
                break;
              case 't':
                muteList.tags.push({ type: 'tag', value, reason, private: true });
                break;
              case 'e':
                muteList.threads.push({ type: 'thread', value, reason, private: true });
                break;
            }
          }
        } else {
          // Legacy Mutable object format: {pubkeys:[...], words:[...], ...}
          if (privateData.pubkeys) {
            muteList.pubkeys.push(
              ...privateData.pubkeys.map((p: MutedPubkey) => ({ ...p, private: true }))
            );
          }
          if (privateData.words) {
            muteList.words.push(
              ...privateData.words.map((w: MutedWord) => ({ ...w, private: true }))
            );
          }
          if (privateData.tags) {
            muteList.tags.push(...privateData.tags.map((t: MutedTag) => ({ ...t, private: true })));
          }
          if (privateData.threads) {
            muteList.threads.push(
              ...privateData.threads.map((t: MutedThread) => ({ ...t, private: true }))
            );
          }
        }
      }
    } catch (error) {
      console.warn('Failed to decrypt private mutes:', error);
      // Continue with public mutes only
      muteList.unreadable = true;
    }
  }

  return muteList;
}

/**
 * Save what the member changed in the editor since it loaded (`before` →
 * `after`), on top of the list as it is on their relays now. Returns the
 * list that is there afterwards. Throws, with a message for the member and
 * nothing published, when that list or its private part can't be read.
 */
export async function saveMuteChanges(
  before: MuteList,
  after: MuteList,
  authorPubkey: string
): Promise<MuteList> {
  const { list } = await editOwnList(get(ndk), authorPubkey, MUTE_LIST, (base) =>
    applyEditorChanges(
      base && { tags: base.tags, content: base.content ?? '' },
      before,
      after,
      muteCryptoFor(authorPubkey)
    )
  );
  if (!list) return { pubkeys: [], words: [], tags: [], threads: [] };
  return parseMuteListEvent({
    tags: list.tags,
    content: list.content ?? '',
    pubkey: authorPubkey
  } as NDKEvent);
}
