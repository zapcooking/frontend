/**
 * "Share with a friend" links: `zap.cooking/with/<who>`, where who is the sender's
 * zap.cooking name or their npub. Making one signs nothing and stores nothing.
 *
 * Also used by the link previews, so it can't import browser code.
 */
import { nip19 } from 'nostr-tools';

// Always the live site, as ShareModal does: a preview's address would stop working.
const SITE = 'https://zap.cooking';
const NAME_RE = /^[a-z0-9-_.]{1,30}$/;

/** Who a link names: an account, or a zap.cooking name still to look up. */
export type Friend = { pubkey: string } | { name: string };

export function friendLinkFor(pubkey: string, handle = ''): string {
  return `${SITE}/with/${handle || nip19.npubEncode(pubkey)}`;
}

/**
 * Reads the last part of a link, or null when it names nobody. Relays named in it
 * are left out: ours never name any, and a stranger's could have the browser
 * contact any number of addresses as soon as the page opens.
 */
export function friendIn(part: string): Friend | null {
  const who = part.trim().replace(/\/+$/, '').toLowerCase();
  if (/^(npub|nprofile)1/.test(who)) {
    try {
      const decoded = nip19.decode(who);
      if (decoded.type === 'npub') return { pubkey: decoded.data };
      if (decoded.type === 'nprofile') return { pubkey: decoded.data.pubkey };
    } catch {
      // Cut off or mistyped.
    }
    return null;
  }
  return NAME_RE.test(who) ? { name: who } : null;
}

/** The account that has this name, null when nobody does. Throws when it can't be checked. */
export async function pubkeyOfName(name: string): Promise<string | null> {
  const res = await fetch(`/.well-known/nostr.json?name=${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`status ${res.status}`);
  const pubkey = (await res.json())?.names?.[name];
  return typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : null;
}
