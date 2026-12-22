/** Does this address on the site open something by a blocked account? */
import { nip19 } from 'nostr-tools';
import { isBlockedPubkey } from './blockedAccounts';

const NIP19 = /^(?:npub|nprofile|nevent|naddr|note)1[0-9a-z]+$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

/** `/nostr:npub1…` opens the same page as `/npub1…`; the colon may be escaped. */
const bareId = (segment: string) => segment.replace(/^nostr(?::|%3a)/i, '');

function opensBlocked(segment: string, blockedIds: ReadonlySet<string>): boolean {
  if (HEX64.test(segment)) {
    // Either an account or a post: the two look the same.
    return isBlockedPubkey(segment) || blockedIds.has(segment.toLowerCase());
  }
  if (!NIP19.test(segment)) return false;
  try {
    const { type, data } = nip19.decode(segment.toLowerCase());
    if (type === 'npub') return isBlockedPubkey(data);
    if (type === 'note') return blockedIds.has(data);
    if (type === 'nprofile' || type === 'naddr') return isBlockedPubkey(data.pubkey);
    if (type === 'nevent') return isBlockedPubkey(data.author) || blockedIds.has(data.id);
  } catch {
    // Not a real identifier: the page itself says so.
  }
  return false;
}

/**
 * Profiles, recipes, articles, packs and lists carry the account in the link,
 * so they are caught before anything loads. A bare post id doesn't: that one is
 * known once a relay has sent the post and it was dropped (`blockedEventIds`).
 */
export function isBlockedLink(pathname: string, blockedIds: ReadonlySet<string>): boolean {
  return pathname.split('/').some((segment) => opensBlocked(bareId(segment), blockedIds));
}
