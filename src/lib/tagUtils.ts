import {
  recipeTags,
  type recipeTagSimple,
  TAG_ALIASES,
  RECIPE_TAGS,
  RECIPE_TAG_PREFIX_NEW,
  RECIPE_TAG_PREFIX_LEGACY,
  isHiddenRecipeEvent
} from './consts';
import { ndk, ndkConnected } from './nostr';
import { get } from 'svelte/store';
import type { NDKFilter } from '@nostr-dev-kit/ndk';
import { markOnce } from './perf/explorePerf';
import {
  isHex64,
  keepOrLookupRelayHint,
  lookupRelayHint,
  sanitizeRelayHint,
  type RelayHintMap
} from './relayHints';
import { parseCoordinate } from './coordinate';

/**
 * Normalize a tag name using aliases
 */
export function normalizeTag(tag: string): string {
  const normalized = tag.trim();
  // Check if there's an alias for this tag
  if (TAG_ALIASES[normalized]) {
    return TAG_ALIASES[normalized];
  }
  return normalized;
}

/**
 * Filter tags based on a search query
 */
export function filterTags(query: string, tags: recipeTagSimple[] = recipeTags): recipeTagSimple[] {
  if (!query || query.trim() === '') {
    return tags;
  }

  const normalizedQuery = query.toLowerCase().trim();

  return tags.filter((tag) => {
    const normalizedTitle = normalizeTag(tag.title).toLowerCase();
    return normalizedTitle.includes(normalizedQuery);
  });
}

/**
 * Get tag with count (for display purposes)
 */
export type TagWithCount = recipeTagSimple & {
  count?: number;
};

/**
 * Compute popular tags (top 8) based on recipe usage
 * Falls back to a default list if usage data isn't available
 */
export async function computePopularTags(limit: number = 8): Promise<TagWithCount[]> {
  // Default popular tags as fallback
  const defaultPopular: string[] = [
    'Easy',
    'Quick',
    'Breakfast',
    'Italian',
    'Mexican',
    'Chicken',
    'Dessert',
    'Asian'
  ];

  try {
    const ndkInstance = get(ndk);
    if (!ndkInstance || !get(ndkConnected)) {
      console.warn('NDK not connected, using default popular tags');
      return getTagsWithCounts(defaultPopular);
    }

    // Fetch recent recipes to count tag usage (support both legacy and new tags)
    const filter: NDKFilter = {
      limit: 1000, // Get a good sample
      kinds: [30023],
      '#t': RECIPE_TAGS
    };

    const tagCounts = new Map<string, number>();
    let eventCount = 0;

    return new Promise((resolve) => {
      const subscription = ndkInstance.subscribe(filter, { closeOnEose: true });
      const timeout = setTimeout(() => {
        subscription.stop();
        resolve(getPopularTagsFromCounts(tagCounts, defaultPopular, limit));
      }, 5000); // 5 second timeout

      subscription.on('event', (event) => {
        // t3_explore_first_live_event_received: When the Explore page receives the first Nostr event
        if (eventCount === 0) {
          markOnce('t3_explore_first_live_event_received');
        }
        eventCount++;
        if (isHiddenRecipeEvent(event)) return;
        // Extract tags from the event (support both legacy and new prefixes)
        const tags = event.tags.filter(
          (t) =>
            Array.isArray(t) &&
            t[0] === 't' &&
            (t[1]?.startsWith(`${RECIPE_TAG_PREFIX_LEGACY}-`) ||
              t[1]?.startsWith(`${RECIPE_TAG_PREFIX_NEW}-`))
        );

        tags.forEach((tag) => {
          if (Array.isArray(tag) && tag[1]) {
            // Remove either prefix
            const tagName = tag[1]
              .replace(`${RECIPE_TAG_PREFIX_NEW}-`, '')
              .replace(`${RECIPE_TAG_PREFIX_LEGACY}-`, '')
              .replace(/-/g, ' ');
            // Convert back to title case for matching
            const normalizedTag = normalizeTag(
              tagName
                .split(' ')
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
                .join(' ')
            );

            if (normalizedTag) {
              tagCounts.set(normalizedTag, (tagCounts.get(normalizedTag) || 0) + 1);
            }
          }
        });
      });

      subscription.on('eose', () => {
        clearTimeout(timeout);
        subscription.stop();
        resolve(getPopularTagsFromCounts(tagCounts, defaultPopular, limit));
      });
    });
  } catch (error) {
    console.error('Error computing popular tags:', error);
    return getTagsWithCounts(defaultPopular);
  }
}

/**
 * Get popular tags from counts map
 */
function getPopularTagsFromCounts(
  tagCounts: Map<string, number>,
  fallback: string[],
  limit: number
): TagWithCount[] {
  if (tagCounts.size === 0) {
    return getTagsWithCounts(fallback.slice(0, limit));
  }

  // Sort by count and get top tags
  const sorted = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }));

  // Get tag objects with counts
  const result: TagWithCount[] = [];
  for (const { tag, count } of sorted) {
    const tagObj = recipeTags.find(
      (t) => normalizeTag(t.title).toLowerCase() === normalizeTag(tag).toLowerCase()
    );
    if (tagObj) {
      result.push({ ...tagObj, count });
    }
  }

  // Fill remaining slots with fallback if needed
  if (result.length < limit) {
    const usedTags = new Set(result.map((t) => t.title));
    for (const fallbackTag of fallback) {
      if (result.length >= limit) break;
      if (!usedTags.has(fallbackTag)) {
        const tagObj = recipeTags.find((t) => t.title === fallbackTag);
        if (tagObj) {
          result.push(tagObj);
        }
      }
    }
  }

  return result.slice(0, limit);
}

/**
 * Get tag objects with optional counts from tag names
 */
function getTagsWithCounts(tagNames: string[]): TagWithCount[] {
  return tagNames
    .map((name) => recipeTags.find((t) => t.title === name))
    .filter((tag): tag is recipeTagSimple => tag !== undefined)
    .map((tag) => ({ ...tag }));
}

/**
 * Get tag object by name
 */
export function getTagByName(name: string): recipeTagSimple | undefined {
  const normalized = normalizeTag(name);
  return recipeTags.find((t) => normalizeTag(t.title).toLowerCase() === normalized.toLowerCase());
}

/**
 * Generate NIP-22 compliant tags for commenting on longform content (kind 30023)
 * Returns an array of tags following the NIP-22 structure with both root and parent scope.
 *
 * @param event - The longform event (kind 30023) being commented on
 * @param parentEvent - Optional parent comment if this is a nested reply
 * @returns Array of tag tuples ready to be assigned to an NDKEvent
 */
export function buildNip22CommentTags(
  event: { kind: number; pubkey: string; id: string; tags: string[][] },
  parentEvent?: { id: string; pubkey: string; tags: string[][] },
  hints?: RelayHintMap | null
): string[][] {
  // NIP-22 addressable-root structure applies when the root is an
  // addressable event (parameterized replaceable, kind range 30000–39999
  // per NIP-01) WITH a `d` tag. An event in the addressable kind range
  // that lacks a `d` tag is malformed; fall through to NIP-10 rather
  // than emit the non-canonical d-less fallback tags.
  const hasDTag = event.tags.some((tag) => tag[0] === 'd');
  const isAddressable = event.kind >= 30000 && event.kind < 40000 && hasDTag;
  if (!isAddressable) {
    // NIP-10: each `e` tag carries a relay hint (3rd slot) and the
    // referenced note's author pubkey (5th slot, omitted only when the
    // root author is unknown) so outbox-aware readers can locate the note
    // even when a relay hint misses.
    const nip10ETag = (
      id: string,
      relay: string,
      marker: 'root' | 'reply',
      pubkey: string
    ): string[] => (pubkey ? ['e', id, relay, marker, pubkey] : ['e', id, relay, marker]);

    const pushUniqueP = (tags: string[][], pubkey: string | undefined) => {
      if (!pubkey) return;
      if (!tags.some((t) => t[0] === 'p' && t[1] === pubkey)) {
        tags.push(['p', pubkey]);
      }
    };

    const eventExistingRoot = event.tags.find(
      (t) => t[0] === 'e' && t[3] === 'root' && t[1] && t[1] !== event.id
    );

    if (parentEvent) {
      // Reply to a comment — NIP-10 requires root + reply markers,
      // plus p tags for both root author and parent author.
      // TODO(nip-10): per spec, reply's p tags SHOULD include ALL of the
      // parent event's p tags (in addition to the parent's own pubkey),
      // so every participant in the thread keeps getting notifications.
      // The current implementation only forwards root + parent pubkeys,
      // which under-notifies on deep threads. Fixing widens notification
      // traffic (visible behavior change) so it belongs in its own commit.
      if (eventExistingRoot) {
        // The caller's `event` fallback was itself a mid-thread reply
        // (e.g. thread root wasn't loaded). Preserve its root tag's id,
        // valid wss:// relay hint, and 5th-slot author pubkey.
        const rootId = eventExistingRoot[1];
        const rootAuthor = isHex64(eventExistingRoot[4]) ? eventExistingRoot[4] : '';
        const rootRelay = keepOrLookupRelayHint(eventExistingRoot[2], rootAuthor, hints);
        const parentRelay = lookupRelayHint(hints, parentEvent.pubkey);
        const tags: string[][] = [
          nip10ETag(rootId, rootRelay, 'root', rootAuthor),
          nip10ETag(parentEvent.id, parentRelay, 'reply', parentEvent.pubkey)
        ];
        pushUniqueP(tags, rootAuthor);
        pushUniqueP(tags, event.pubkey);
        pushUniqueP(tags, parentEvent.pubkey);
        return tags;
      }

      const parentRootTag = parentEvent.tags.find(
        (t) => t[0] === 'e' && t[3] === 'root' && t[1] === event.id
      );
      const rootRelay = keepOrLookupRelayHint(parentRootTag?.[2], event.pubkey, hints);
      const parentRelay = lookupRelayHint(hints, parentEvent.pubkey);
      const tags: string[][] = [
        nip10ETag(event.id, rootRelay, 'root', event.pubkey),
        nip10ETag(parentEvent.id, parentRelay, 'reply', parentEvent.pubkey)
      ];
      pushUniqueP(tags, event.pubkey);
      pushUniqueP(tags, parentEvent.pubkey);
      return tags;
    } else if (eventExistingRoot) {
      // Single-arg reply to a note that is already a reply (e.g. feed card):
      // preserve the original thread root (id, valid relay hint, author) and
      // mark the answered note as `reply`.
      const rootId = eventExistingRoot[1];
      const rootAuthor = isHex64(eventExistingRoot[4]) ? eventExistingRoot[4] : '';
      const rootRelay = keepOrLookupRelayHint(eventExistingRoot[2], rootAuthor, hints);
      const parentRelay = lookupRelayHint(hints, event.pubkey);
      const tags: string[][] = [
        nip10ETag(rootId, rootRelay, 'root', rootAuthor),
        nip10ETag(event.id, parentRelay, 'reply', event.pubkey)
      ];
      pushUniqueP(tags, rootAuthor);
      pushUniqueP(tags, event.pubkey);
      return tags;
    } else {
      // Direct reply to the root — NIP-10: single "root" marker
      const rootRelay = lookupRelayHint(hints, event.pubkey);
      const tags: string[][] = [nip10ETag(event.id, rootRelay, 'root', event.pubkey)];
      pushUniqueP(tags, event.pubkey);
      return tags;
    }
  }

  // NIP-22 structure for addressable-root comments (kind 1111)
  const dTag = event.tags.find((t) => t[0] === 'd')?.[1];

  if (!dTag) {
    // Fallback if no d tag - use simple e-tag structure
    const rootRelay = lookupRelayHint(hints, event.pubkey);
    if (parentEvent) {
      const parentRelay = lookupRelayHint(hints, parentEvent.pubkey);
      return [
        ['e', event.id, rootRelay, event.pubkey],
        ['e', parentEvent.id, parentRelay, parentEvent.pubkey],
        ['p', event.pubkey],
        ['p', parentEvent.pubkey]
      ];
    } else {
      return [
        ['e', event.id, rootRelay, event.pubkey],
        ['p', event.pubkey]
      ];
    }
  }

  const addressTag = `${event.kind}:${event.pubkey}:${dTag}`;
  const explicitRelay = sanitizeRelayHint(event.tags.find((t) => t[0] === 'relay')?.[1]);
  const rootRelay = explicitRelay || lookupRelayHint(hints, event.pubkey);

  if (parentEvent) {
    // Nested reply to a comment — preserve root scope, update parent scope
    const parentATag = parentEvent.tags.find((t) => t[0] === 'A' || t[0] === 'a');
    const parentKTag = parentEvent.tags.find((t) => t[0] === 'K');
    const parentPTag = parentEvent.tags.find((t) => t[0] === 'P');
    const parentRelay = lookupRelayHint(hints, parentEvent.pubkey);

    if (parentATag && parentKTag && parentPTag) {
      // Parent has proper NIP-22 structure — inherit root scope, keeping any
      // valid wss:// relay hint the parent carried before falling back to
      // author write-relay hints.
      const inheritedARelay =
        keepOrLookupRelayHint(parentATag[2], parentPTag[1], hints) || rootRelay;
      const inheritedPRelay =
        keepOrLookupRelayHint(parentPTag[2], parentPTag[1], hints) || inheritedARelay;
      // NIP-22: A/a tags get 3 elements (no pubkey), E/e tags get 4 (with pubkey)
      return [
        // Root scope (uppercase) — inherited from parent
        ['A', parentATag[1], inheritedARelay],
        ['K', parentKTag[1]],
        ['P', parentPTag[1], inheritedPRelay],
        // Parent scope (lowercase) — points to the comment being replied to
        ['e', parentEvent.id, parentRelay, parentEvent.pubkey],
        ['k', '1111'],
        ['p', parentEvent.pubkey, parentRelay]
      ];
    } else {
      // Parent doesn't have proper NIP-22 structure — build from scratch
      return [
        // Root scope (uppercase)
        ['A', addressTag, rootRelay],
        ['K', String(event.kind)],
        ['P', event.pubkey, rootRelay],
        // Parent scope (lowercase) — points to the comment being replied to
        ['e', parentEvent.id, parentRelay, parentEvent.pubkey],
        ['k', '1111'],
        ['p', parentEvent.pubkey, parentRelay]
      ];
    }
  } else {
    // Top-level comment — root and parent scope are the same
    // NIP-22: A/a tags get 3 elements (no pubkey)
    const tags: string[][] = [
      // Root scope (uppercase)
      ['A', addressTag, rootRelay],
      ['K', String(event.kind)],
      ['P', event.pubkey, rootRelay],
      // Parent scope (lowercase) — same as root for top-level
      ['a', addressTag, rootRelay],
      ['k', String(event.kind)],
      ['p', event.pubkey, rootRelay]
    ];
    // For top-level comments on addressable events, also include an e tag
    // referencing the root event's id (per NIP-22 spec example)
    if (event.id) {
      tags.push(['e', event.id, rootRelay, event.pubkey]);
    }
    return tags;
  }
}

/** The tag shape needed to reply to a NIP-22 comment (kind 1111). */
export interface Nip22CommentTarget {
  id: string;
  pubkey: string;
  kind?: number;
  tags: string[][];
}

/**
 * Tags for replying to a NIP-22 comment, whatever the thread's root kind.
 *
 * Copies the parent comment's uppercase root scope — the first non-empty tag
 * of each name in `E`/`A`/`I`, plus `K` and `P`, in the parent's own order —
 * then appends the reply scope pointing at the parent: lowercase `e`/`k`/`p`.
 * The `e` tag's fourth element is the parent AUTHOR's pubkey, not a NIP-10
 * marker.
 *
 * When `hints` is supplied, any valid `wss://` relay hint already carried on
 * uppercase `E`/`A` root tags is preserved, while missing or non-`wss://`
 * relay slots are backfilled from the root author's resolved write relay.
 *
 * Returns null when the parent comment carries none of `E`/`A`/`I` — an
 * unscoped comment can't be threaded by anyone, so the caller falls back
 * to a NIP-10 kind-1 reply instead of publishing a comment that no
 * client (including ours) could place in a tree.
 *
 * This function is the single derivation for the reply: kind 1111 iff it
 * returns tags, kind 1 otherwise, so the kind and the tag set can never
 * disagree.
 */
export function buildNip22CommentReplyTags(
  parent: Nip22CommentTarget,
  relayHint = '',
  hints?: RelayHintMap | null
): string[][] | null {
  const ROOT_SCOPE_NAMES = new Set(['E', 'A', 'I', 'K', 'P']);
  const seenNames = new Set<string>();
  const rootScope: string[][] = [];
  for (const tag of parent.tags || []) {
    const name = tag?.[0];
    if (!name || !ROOT_SCOPE_NAMES.has(name)) continue;
    if (tag.length < 2 || !tag[1]) continue;
    if (seenNames.has(name)) continue; // one tag per name, parent's order
    seenNames.add(name);
    rootScope.push([...tag]);
  }

  const hasRootAddress =
    seenNames.has('E') || seenNames.has('A') || seenNames.has('I');
  if (!hasRootAddress) return null;

  if (hints) {
    const pTag = rootScope.find((t) => t[0] === 'P');
    const eTag = rootScope.find((t) => t[0] === 'E');
    const aTag = rootScope.find((t) => t[0] === 'A');
    const rootAuthor =
      (pTag && isHex64(pTag[1]) ? pTag[1] : '') ||
      (eTag && isHex64(eTag[3]) ? eTag[3] : '') ||
      (aTag ? parseCoordinate(aTag[1])?.pubkey ?? '' : '');

    for (let i = 0; i < rootScope.length; i++) {
      const tag = rootScope[i];
      if (tag[0] === 'E') {
        const author = isHex64(tag[3]) ? tag[3] : rootAuthor;
        const hint = keepOrLookupRelayHint(tag[2], author, hints);
        rootScope[i] = author ? ['E', tag[1], hint, author] : ['E', tag[1], hint];
      } else if (tag[0] === 'A') {
        const aAuthor = parseCoordinate(tag[1])?.pubkey || rootAuthor;
        const hint = keepOrLookupRelayHint(tag[2], aAuthor, hints);
        if (hint || tag.length >= 3) {
          rootScope[i] = ['A', tag[1], hint];
        }
      }
    }
  }

  const parentRelay = sanitizeRelayHint(relayHint) || lookupRelayHint(hints, parent.pubkey);

  return [
    ...rootScope,
    ['e', parent.id, parentRelay, parent.pubkey],
    ['k', '1111'],
    ['p', parent.pubkey]
  ];
}
