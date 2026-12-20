/**
 * Vanity share URLs for premium members: zap.cooking/<handle>/<slug>
 *
 * The handle must be the author's verified @zap.cooking name (asked from
 * /api/nip05/name, same source the [handle]/[slug] route resolves
 * against). Returns '' when the author has no handle — callers
 * keep their minted-short-link default in that case.
 */

import { isReservedName } from './reservedNames';

const HANDLE_RE = /^[a-z0-9-_.]{1,30}$/;

// Shared by the reads page and the Recipe component (both render share
// modals for the same event); a short memo keeps the double resolution
// to one request. A failed one is not remembered.
const NAME_TTL_MS = 30_000;
const names = new Map<string, { at: number; name: Promise<string> }>();

async function fetchName(pubkey: string): Promise<string> {
  const res = await fetch(`/api/nip05/name?pubkey=${pubkey}`);
  if (!res.ok) throw new Error(`status ${res.status}`);
  const name = (await res.json())?.name;
  // Links under a page's own name would open that page instead.
  return typeof name === 'string' && HANDLE_RE.test(name) && !isReservedName(name) ? name : '';
}

/** Drop the remembered names (tests, forced refresh). */
export function clearVanityDirectoryCache(): void {
  names.clear();
}

/**
 * Reverse lookup: the author's verified handle, or '' when they don't
 * have one. Used for namespaced short codes (zap.cooking/<handle>/<code>).
 */
export async function resolveHandleForPubkey(pubkey: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return '';
  let entry = names.get(pubkey);
  if (!entry || Date.now() - entry.at >= NAME_TTL_MS) {
    entry = { at: Date.now(), name: fetchName(pubkey) };
    names.set(pubkey, entry);
  }
  try {
    return await entry.name;
  } catch {
    if (names.get(pubkey) === entry) names.delete(pubkey);
    return '';
  }
}

/**
 * Resolve the author's vanity share URL for a `d` identifier, or '' when
 * the author has no verified handle.
 */
export async function resolveVanityShareUrl(pubkey: string, dTag: string): Promise<string> {
  if (!pubkey || !dTag) return '';
  const handle = await resolveHandleForPubkey(pubkey);
  return handle ? `https://zap.cooking/${handle}/${dTag}` : '';
}
