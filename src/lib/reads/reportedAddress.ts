/**
 * The address kept with a report is the reported post's own, or is marked as not checked.
 *
 * A post's id is the hash of its author, kind, tags and text, so the post itself shows which
 * address is its own. The sender can include it as `event`; it is only read here and never
 * stored. A report is never refused over its address.
 */
import { getEventHash, nip19, type UnsignedEvent } from 'nostr-tools';

const isAddressable = (kind: number) => kind >= 30000 && kind < 40000;

/** What a post's id is made from, besides its author. */
export type ReportedEvent = Pick<UnsignedEvent, 'kind' | 'created_at' | 'tags' | 'content'>;

/** Longer posts go without: a report must not fail because the post is big. */
const MAX_EVENT_CHARS = 100_000;

/** For the sender: the post, when it has an address to prove. */
export function eventForReport(post: Partial<ReportedEvent>): ReportedEvent | undefined {
  const { kind, created_at, tags, content } = post;
  if (kind === undefined || !isAddressable(kind)) return undefined;
  if (created_at === undefined || !tags || content === undefined) return undefined;
  const event = { kind, created_at, tags, content };
  return JSON.stringify(event).length <= MAX_EVENT_CHARS ? event : undefined;
}

export interface CheckedAddress {
  naddr: string;
  /** Only true when it's known to be this post's. */
  addressChecked: boolean;
}

export function checkReportedAddress(report: {
  eventId: string;
  pubkey: string;
  naddr: string;
  event?: unknown;
}): CheckedAddress {
  const { eventId, pubkey, naddr } = report;
  const unknown = { naddr, addressChecked: false };
  // The address is all there is: it says what was reported.
  if (!eventId) return unknown;

  const real = realAddress(eventId, pubkey, report.event);
  if (real !== null) return { naddr: real, addressChecked: real !== '' };

  const at = readAddress(naddr);
  return at && at.pubkey !== pubkey ? { naddr: '', addressChecked: false } : unknown;
}

function readAddress(naddr: string): nip19.AddressPointer | null {
  try {
    const { type, data } = nip19.decode(naddr);
    return type === 'naddr' ? data : null;
  } catch {
    return null;
  }
}

/** '' for a post that has no address, null when `event` doesn't prove anything. */
function realAddress(eventId: string, pubkey: string, event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  try {
    const { kind, created_at, tags, content } = event as ReportedEvent;
    // Throws for anything that isn't the shape of a post.
    if (getEventHash({ pubkey, kind, created_at, tags, content }) !== eventId) return null;
    if (!isAddressable(kind)) return '';
    const identifier = tags.find((t) => t[0] === 'd')?.[1] ?? '';
    const naddr = nip19.naddrEncode({ kind, pubkey, identifier });
    // A very long name doesn't fit in an address, which would then point somewhere else.
    return readAddress(naddr)?.identifier === identifier ? naddr : '';
  } catch {
    return null;
  }
}
