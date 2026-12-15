import NDK, { NDKEvent, type NDKFilter } from '@nostr-dev-kit/ndk';

export interface HighlightItem {
  id: string;
  pubkey: string;
  content: string;
  comment?: string;
  context?: string;
  addressTag?: string;
  eventId?: string;
  sourceUrl?: string;
  authorPubkey?: string;
  createdAt: number;
  event?: NDKEvent;
}

export interface CreateHighlightOptions {
  /** Highlighted excerpt text */
  text: string;
  /** Optional commentary (creates a quote highlight per NIP-84) */
  comment?: string;
  /** Surrounding paragraph context */
  context?: string;
  /** Addressable reference `kind:pubkey:dTag` (e.g. recipes/reads `30023:...`) */
  addressTag?: string;
  /** Specific event id */
  eventId?: string;
  /** Author pubkey of the highlighted work */
  authorPubkey?: string;
  /** Canonical URL fallback */
  sourceUrl?: string;
}

/**
 * Build NIP-84 (`kind:9802`) tags for a highlight event.
 */
export function buildHighlightTags(options: CreateHighlightOptions): string[][] {
  const tags: string[][] = [];

  if (options.addressTag) {
    tags.push(['a', options.addressTag]);
  }
  if (options.eventId) {
    tags.push(['e', options.eventId]);
  }
  if (options.sourceUrl) {
    tags.push(['r', options.sourceUrl]);
  }
  if (options.authorPubkey) {
    tags.push(['p', options.authorPubkey, '', 'author']);
  }
  if (options.context && options.context.trim()) {
    tags.push(['context', options.context.trim()]);
  }
  if (options.comment && options.comment.trim()) {
    tags.push(['comment', options.comment.trim()]);
  }

  return tags;
}

/**
 * Parse a NIP-84 `kind:9802` event into a structured HighlightItem.
 */
export function parseHighlightEvent(
  event: Pick<NDKEvent, 'id' | 'pubkey' | 'content' | 'tags' | 'created_at'>
): HighlightItem | null {
  const content = (event.content || '').trim();
  if (!content) return null;

  const tags = event.tags || [];
  const addressTag = tags.find((t) => t[0] === 'a')?.[1];
  const eventId = tags.find((t) => t[0] === 'e')?.[1];
  const sourceUrl = tags.find((t) => t[0] === 'r')?.[1];
  const authorTag =
    tags.find((t) => t[0] === 'p' && t[3] === 'author') ||
    tags.find((t) => t[0] === 'p');
  const context = tags.find((t) => t[0] === 'context')?.[1];
  const comment = tags.find((t) => t[0] === 'comment')?.[1];

  return {
    id: event.id,
    pubkey: event.pubkey,
    content,
    comment: comment?.trim() || undefined,
    context: context?.trim() || undefined,
    addressTag,
    eventId,
    sourceUrl,
    authorPubkey: authorTag?.[1],
    createdAt: event.created_at || 0
  };
}

/**
 * Publish a NIP-84 `kind:9802` highlight event.
 */
export async function publishHighlight(
  ndk: NDK,
  options: CreateHighlightOptions
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to publish a highlight.');
  }
  const text = options.text.trim();
  if (!text) {
    throw new Error('Highlight text cannot be empty.');
  }

  const event = new NDKEvent(ndk);
  event.kind = 9802;
  event.content = text;
  event.tags = buildHighlightTags(options);

  await event.sign();
  await event.publish();
  return event;
}

/**
 * Fetch NIP-84 `kind:9802` highlights referencing an addressable coordinate (`a` tag).
 */
export async function fetchHighlightsForAddress(
  ndk: NDK,
  addressTag: string,
  timeoutMs = 3500
): Promise<HighlightItem[]> {
  if (!addressTag) return [];

  const filter: NDKFilter = {
    kinds: [9802 as number],
    '#a': [addressTag],
    limit: 50
  };

  try {
    const events = await Promise.race([
      ndk.fetchEvents(filter),
      new Promise<Set<NDKEvent>>((resolve) =>
        setTimeout(() => resolve(new Set()), timeoutMs)
      )
    ]);

    const items: HighlightItem[] = [];
    for (const ev of events) {
      const parsed = parseHighlightEvent(ev);
      if (parsed) {
        parsed.event = ev;
        items.push(parsed);
      }
    }

    return items.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}
