import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type { TargetType } from '$lib/types/reactions';
import { customEmojiTag } from '$lib/customEmoji';
import { addClientTagToEvent } from '$lib/nip89';
import { getAuthManager } from '$lib/authManager';
import { buildInboxAwareRelaySet, resolveAuthorRelayHint } from '$lib/nip65Routing';
import { observedEventRelays, sanitizeRelayHint } from '$lib/relayHints';

export interface PublishReactionOptions {
  ndk: NDK;
  targetEvent: NDKEvent;
  emoji: string;
  /** The picture and set of a custom emoji (NIP-30); `emoji` is its `:shortcode:`. */
  custom?: { url: string; set?: string };
  targetType: TargetType;
}

export interface ReactionTarget {
  id: string;
  kind?: number;
  pubkey: string;
  author?: { hexpubkey?: string };
  tags: string[][];
}

/**
 * Build NIP-25 reaction tags for a target event.
 *
 * Includes a validated public `wss://` relay hint and the target author's
 * pubkey on `e` (`['e', id, hint, pubkey]`), the hint on `p` when present
 * (`['p', pubkey, hint]`), `a` with hint when reacting to an addressable
 * recipe/article, and `k` carrying the target kind.
 */
export function buildReactionTags(
  event: ReactionTarget,
  targetType: TargetType,
  relayHint = ''
): string[][] {
  const pubkey = event.author?.hexpubkey || event.pubkey;
  const hint = sanitizeRelayHint(relayHint);
  const pTag = hint ? ['p', pubkey, hint] : ['p', pubkey];
  const tags: string[][] = [];

  if (targetType === 'recipe') {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
    const address = `${event.kind}:${pubkey}:${dTag}`;
    tags.push(hint ? ['a', address, hint] : ['a', address]);
    if (event.id) {
      tags.push(['e', event.id, hint, pubkey]);
    }
    tags.push(pTag);
  } else {
    tags.push(['e', event.id, hint, pubkey]);
    tags.push(pTag);
  }

  if (event.kind !== undefined) {
    tags.push(['k', String(event.kind)]);
  }

  return tags;
}

/**
 * Publish a reaction (kind 7) to a target event
 * @returns The published reaction event, or null if failed
 */
export async function publishReaction(
  options: PublishReactionOptions
): Promise<NDKEvent | null> {
  const { ndk, targetEvent, emoji, custom, targetType } = options;

  if (!ndk.signer) {
    console.log('No signer available - cannot publish reaction');
    return null;
  }

  try {
    // Ensure NIP-46 signer is ready if using remote signer
    const authManager = getAuthManager();
    if (authManager) {
      await authManager.ensureNip46SignerReady();
    }

    const targetPubkey = targetEvent.author?.hexpubkey || targetEvent.pubkey;
    const hint = await resolveAuthorRelayHint(targetPubkey, observedEventRelays(targetEvent));

    const reactionEvent = new NDKEvent(ndk);
    reactionEvent.kind = 7;
    reactionEvent.content = emoji;
    reactionEvent.tags = buildReactionTags(targetEvent, targetType, hint);

    if (custom) reactionEvent.tags.push(customEmojiTag({ shortcode: emoji.slice(1, -1), ...custom }));

    // Add NIP-89 client tag
    addClientTagToEvent(reactionEvent);

    // Sign and publish with timeout
    await reactionEvent.sign();

    // NIP-65 inbox routing — fan out to the reacted-to author's read
    // relays so the reaction lands where they read. Falls back to the
    // NDK pool's relays when the recipient hasn't published a kind:10002
    // (cache returns no inbox URLs, and the pool itself is the base).
    const relaySet =
      (await buildInboxAwareRelaySet({ event: reactionEvent, ndk })) ?? undefined;

    const publishPromise = reactionEvent.publish(relaySet);
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Publishing timeout - signer may not be responding')), 30000);
    });

    await Promise.race([publishPromise, timeoutPromise]);

    console.log(`Published reaction ${emoji} to ${targetType}:`, reactionEvent.id);
    return reactionEvent;
  } catch (error) {
    console.error('Error publishing reaction:', error);
    return null;
  }
}

/**
 * Check if user is authenticated and can publish
 */
export function canPublishReaction(ndk: NDK, userPubkey: string): boolean {
  return !!userPubkey && !!ndk.signer;
}
