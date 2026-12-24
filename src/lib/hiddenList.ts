/**
 * The "hide everywhere" list: accounts and single posts an admin has hidden for
 * everyone, on /admin/reads-moderation. Only a person adds to it, never a word
 * match or a report, and it is separate from the article lists in $lib/reads.
 *
 * What the site and the apps read (/api/hidden) holds SHA-256 hashes, so it
 * can't be read as a directory of the worst posts. Format: docs/hidden-list.md.
 * The filter itself is in $lib/blockedAccounts.
 */
import { nip19 } from 'nostr-tools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** Goes up only if the format changes in a way an older app would misread. */
export const HIDDEN_LIST_VERSION = 1;

/**
 * `address` is for posts that keep their address when they're edited (recipes,
 * articles, some Bites): an edit gets a new id, so an id alone would let it back in.
 */
export type HiddenType = 'account' | 'post' | 'address';

export interface HiddenHashes {
  accounts: string[];
  posts: string[];
  addresses: string[];
}

/** One entry as the review page shows it. */
export interface HiddenItem {
  type: HiddenType;
  /** Account key or post id as lowercase hex, or `kind:pubkey:d`. */
  value: string;
  by: string;
  at: string;
  /** Kept after an undo, so there's a record. */
  undone?: { by: string; at: string };
}

export interface HiddenTarget {
  type: HiddenType;
  value: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const ADDRESS = /^3\d{4}:[0-9a-f]{64}:/;
const MAX_ADDRESS = 1000;

/** Hex of the SHA-256 of the text, as UTF-8. */
export const hashOf = (value: string): string => bytesToHex(sha256(utf8ToBytes(value)));

export const addressOf = (kind: number, pubkey: string, d: string): string =>
  `${kind}:${pubkey.toLowerCase()}:${d}`;

export function isHiddenTarget(type: unknown, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (type === 'account' || type === 'post') return HEX64.test(value);
  return type === 'address' && value.length <= MAX_ADDRESS && ADDRESS.test(value);
}

/** Null for anything that isn't a whole list, so an error page never reads as "nothing hidden". */
export function parseHiddenList(data: unknown): HiddenHashes | null {
  if (!data || typeof data !== 'object') return null;
  const { version, accounts, posts, addresses } = data as Record<string, unknown>;
  const hashes = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((h) => typeof h === 'string' && HEX64.test(h));
  if (version !== HIDDEN_LIST_VERSION) return null;
  if (!hashes(accounts) || !hashes(posts) || !hashes(addresses)) return null;
  return { accounts, posts, addresses };
}

export type TargetProblem = 'unclear' | 'needs-address' | 'unknown';

/** What an admin pasted: an npub, note, nevent, nprofile or naddr, alone or in a link. */
export function readTarget(text: string): HiddenTarget | { problem: TargetProblem } {
  const pasted = text.trim();
  if (isHiddenTarget('address', pasted)) return { type: 'address', value: pasted };
  for (const part of pasted.split(/[/?#\s]+/)) {
    const id = part.replace(/^nostr(?::|%3a)/i, '').toLowerCase();
    // Accounts and posts look the same as bare hex.
    if (HEX64.test(id)) return { problem: 'unclear' };
    if (!/^(npub|nprofile|note|nevent|naddr)1/.test(id)) continue;
    try {
      const { type, data } = nip19.decode(id);
      if (type === 'npub') return { type: 'account', value: data };
      if (type === 'nprofile') return { type: 'account', value: data.pubkey };
      if (type === 'note') return { type: 'post', value: data };
      if (type === 'nevent') {
        if (data.kind !== undefined && data.kind >= 30000 && data.kind < 40000) {
          return { problem: 'needs-address' };
        }
        return { type: 'post', value: data.id };
      }
      if (type === 'naddr') {
        const value = addressOf(data.kind, data.pubkey, data.identifier);
        if (isHiddenTarget('address', value)) return { type: 'address', value };
      }
    } catch {
      // Cut short or mistyped.
    }
  }
  return { problem: 'unknown' };
}
