/**
 * Was this post only ever seen on the Pantry, the members' relay?
 *
 * Everything written there is for members. A repost carries the whole post, and
 * a rebroadcast is the post itself, so either one would make it public.
 */
import { get } from 'svelte/store';
import { ndk } from '$lib/nostr';
import { outboxKey, PANTRY_URL } from '$lib/outboxRelays';
import { observedEventRelays } from '$lib/relayHints';

export const PANTRY_POST_STAYS = 'This post is only in the Pantry, so it stays there.';

const PANTRY = outboxKey(PANTRY_URL);

type Post = Parameters<typeof observedEventRelays>[0] & { id?: string };

/** The relays this copy came from, and any that sent or took the post since the page was opened. */
function relaysOf(post: Post): string[] {
  const urls = observedEventRelays(post);
  // A copy saved in the browser is a plain object and can't look itself up.
  const seen = post.id ? get(ndk)?.subManager?.seenEvents?.get(post.id) : undefined;
  for (const relay of seen ?? []) if (relay?.url) urls.push(relay.url);
  return urls;
}

/**
 * True when the Pantry is the only relay known to have the post. False for a
 * post whose relays aren't known.
 */
export function isPantryOnly(post: Post | null | undefined, alsoFrom: string[] = []): boolean {
  if (!post) return false;
  const urls = [...relaysOf(post), ...alsoFrom];
  return urls.length > 0 && urls.every((url) => outboxKey(url) === PANTRY);
}
