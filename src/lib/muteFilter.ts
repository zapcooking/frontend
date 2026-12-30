/**
 * Mute-list types and the pure checks that read them.
 *
 * Split out of `mutableIntegration.ts` (which re-exports everything here, so
 * existing imports are unchanged) because that module pulls in `$lib/nostr`
 * and therefore `$app/environment`, which is not resolvable under vitest.
 * These checks decide what a member does and does not see, so they are the
 * part that needs tests.
 */

import { getReplyParentId, getThreadRootId } from './thread/replyParent';

// Type definitions (from mutable)
export interface MutedPubkey {
  type: 'pubkey';
  value: string; // hex pubkey
  reason?: string;
  eventRef?: string;
  private?: boolean;
}

export interface MutedWord {
  type: 'word';
  value: string;
  reason?: string;
  private?: boolean;
}

export interface MutedTag {
  type: 'tag';
  value: string;
  reason?: string;
  private?: boolean;
}

export interface MutedThread {
  type: 'thread';
  value: string; // event id
  reason?: string;
  private?: boolean;
}

export interface MuteList {
  pubkeys: MutedPubkey[];
  words: MutedWord[];
  tags: MutedTag[];
  threads: MutedThread[];
  /** Its private part couldn't be read here, so there may be more in it. */
  unreadable?: boolean;
}

/**
 * Check if a pubkey is in the mute list
 */
export function isPubkeyMuted(muteList: MuteList, pubkey: string): boolean {
  return muteList.pubkeys.some((item) => item.value === pubkey);
}

/**
 * Check if content contains muted words
 */
export function containsMutedWord(muteList: MuteList, content: string): boolean {
  if (!content) return false;
  const lowerContent = content.toLowerCase();
  return muteList.words.some((item) => lowerContent.includes(item.value.toLowerCase()));
}

/**
 * Check if event has muted tags
 */
export function hasMutedTag(muteList: MuteList, eventTags: string[][]): boolean {
  // Relays can send malformed tags (null/string entries). Skip anything that
  // is not a real `t` tag with a string value so mute checks never throw.
  const eventHashtags = eventTags
    .filter(
      (tag): tag is string[] =>
        Array.isArray(tag) && tag[0] === 't' && typeof tag[1] === 'string'
    )
    .map((tag) => tag[1].toLowerCase());

  return muteList.tags.some((item) => eventHashtags.includes(item.value.toLowerCase()));
}

/**
 * Check if thread is muted (by exact id — see isEventInMutedConversation
 * for the position-aware check the feeds use).
 */
export function isThreadMuted(muteList: MuteList, eventId: string): boolean {
  return muteList.threads.some((item) => item.value === eventId);
}

/** The parts of an event the mute checks read. */
export interface MutableEventLike {
  id?: string;
  kind?: number;
  pubkey?: string;
  content?: string;
  tags?: string[][];
  /** Who reposted it, when it is shown as a repost. */
  repostedBy?: string | null;
}

/**
 * Is this event inside a muted conversation?
 *
 * A muted `e` id hides an event when it names any position the event
 * occupies in its conversation: the event itself (mute note), its thread
 * root (mute thread — the whole conversation), or its immediate parent
 * (mute note and replies). Deeper descendants of a muted mid-thread note
 * answer *other* replies, so they stay visible — muting "note and replies"
 * is not a transitive thread mute.
 */
function isEventInMutedConversation(muteList: MuteList, event: MutableEventLike): boolean {
  if (muteList.threads.length === 0) return false;

  const ids = new Set<string>();
  if (event.id) {
    ids.add(event.id);
    try {
      const root = getThreadRootId({ id: event.id, kind: event.kind, tags: event.tags ?? [] });
      if (root) ids.add(root);
    } catch {
      // Malformed tags — the event-id check above still applies.
    }
    try {
      const parent = getReplyParentId({ id: event.id, kind: event.kind, tags: event.tags ?? [] });
      if (parent) ids.add(parent);
    } catch {
      // Same.
    }
  }
  return muteList.threads.some((item) => item.value && ids.has(item.value));
}

/**
 * Does the mute list hide this event?
 *
 * Composes the four checks above (pubkey, word, tag, thread) into the single
 * question a feed actually asks, so callers can enforce mutes without also
 * pulling in whatever topic filter they happen to run. A null or absent mute
 * list mutes nothing.
 */
export function isEventMutedBy(
  muteList: MuteList | null | undefined,
  event: MutableEventLike
): boolean {
  if (!muteList) return false;

  if (event.pubkey && isPubkeyMuted(muteList, event.pubkey)) return true;
  if (event.repostedBy && isPubkeyMuted(muteList, event.repostedBy)) return true;
  if (containsMutedWord(muteList, event.content ?? '')) return true;
  if (hasMutedTag(muteList, event.tags ?? [])) return true;
  if (isEventInMutedConversation(muteList, event)) return true;

  return false;
}

/**
 * The events a reader's mute list leaves visible (pubkey, word, tag and
 * thread mutes). No list (signed out, not loaded yet) leaves everything.
 */
export function withoutMuted<T extends MutableEventLike>(
  muteList: MuteList | null | undefined,
  events: T[]
): T[] {
  if (!muteList) return events;
  return events.filter((e) => !isEventMutedBy(muteList, e));
}
