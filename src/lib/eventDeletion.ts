import { writable } from 'svelte/store';
import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { outboxRelaySet } from '$lib/outboxPublish';
import { addClientTagToEvent } from '$lib/nip89';

/**
 * Event IDs deleted by the local user during this session via NIP-09 (kind 5),
 * allowing feed/thread views to immediately reflect the deletion without waiting
 * for relays to prune the event.
 */
export const deletedEventIds = writable<ReadonlySet<string>>(new Set());

export interface DeletableEvent {
  id: string;
  kind?: number;
  pubkey?: string;
  tags?: string[][];
}

/**
 * Build NIP-09 kind:5 deletion tags for an event.
 * Includes `e` tag, `k` tag (when kind is known), and `a` coordinate tag for
 * parameterized replaceable events (kinds 30000-39999 with a `d` tag).
 */
export function buildDeletionTags(event: DeletableEvent): string[][] {
  const tags: string[][] = [['e', event.id]];
  if (typeof event.kind === 'number') {
    tags.push(['k', String(event.kind)]);
    if (event.kind >= 30000 && event.kind < 40000 && event.pubkey) {
      const dTag = event.tags?.find((t) => t[0] === 'd')?.[1];
      if (dTag !== undefined) {
        tags.push(['a', `${event.kind}:${event.pubkey}:${dTag}`]);
      }
    }
  }
  return tags;
}

/**
 * Publish a NIP-09 deletion request (kind 5) for an event authored by the
 * current user, and record the target ID in `deletedEventIds`.
 */
export async function publishEventDeletion(
  ndk: NDK,
  event: DeletableEvent,
  reason = ''
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to delete events.');
  }
  if (!event.id) {
    throw new Error('Event is missing an id.');
  }

  const del = new NDKEvent(ndk);
  del.kind = 5;
  del.content = reason.trim();
  del.tags = buildDeletionTags(event);
  addClientTagToEvent(del);

  await del.sign();
  await del.publish(await outboxRelaySet(del, 'engagement'));

  deletedEventIds.update((set) => {
    const next = new Set(set);
    next.add(event.id);
    return next;
  });

  return del;
}

/**
 * Publish a NIP-09 kind:5 deletion targeting a single event ID + kind
 * (used for unreacting a kind:7 or unreposting a kind:6/16).
 */
export async function publishDeletionById(
  ndk: NDK,
  targetEventId: string,
  targetKind: number,
  reason = ''
): Promise<NDKEvent> {
  return publishEventDeletion(ndk, { id: targetEventId, kind: targetKind }, reason);
}
