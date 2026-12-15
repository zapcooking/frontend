import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { relayListCache } from '$lib/relayListCache';

export interface Nip65RelayEntry {
  url: string;
  read: boolean;
  write: boolean;
}

export interface Nip11RelayInfo {
  name?: string;
  description?: string;
  software?: string;
  version?: string;
  supported_nips?: number[];
  limitation?: {
    auth_required?: boolean;
    payment_required?: boolean;
    max_message_length?: number;
  };
  rttMs: number;
  ok: boolean;
  error?: string;
}

/**
 * Normalize a Nostr relay URL. Only allows secure `wss://` relays
 * (consistent with CSP `connect-src` and NIP-65 recommendations).
 */
export function normalizeWssRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'wss:') return null;
    // Strip default port and trailing slash on root path
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `wss://${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Parse NIP-65 (kind 10002) `r` tags into deduplicated entries with read/write flags.
 */
export function parseNip65Tags(tags: string[][]): Nip65RelayEntry[] {
  const byUrl = new Map<string, Nip65RelayEntry>();
  for (const tag of tags) {
    if (tag[0] !== 'r' || !tag[1]) continue;
    const url = normalizeWssRelayUrl(tag[1]);
    if (!url) continue;
    const marker = tag[2]?.toLowerCase();
    const read = !marker || marker === 'read';
    const write = !marker || marker === 'write';
    const existing = byUrl.get(url);
    if (existing) {
      existing.read = existing.read || read;
      existing.write = existing.write || write;
    } else {
      byUrl.set(url, { url, read, write });
    }
  }
  return Array.from(byUrl.values());
}

/**
 * Convert editable relay entries into canonical NIP-65 `r` tags.
 * Drops invalid URLs and entries where both `read` and `write` are false.
 */
export function buildNip65Tags(entries: Nip65RelayEntry[]): string[][] {
  const seen = new Set<string>();
  const tags: string[][] = [];
  for (const entry of entries) {
    if (!entry.read && !entry.write) continue;
    const url = normalizeWssRelayUrl(entry.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (entry.read && entry.write) {
      tags.push(['r', url]);
    } else if (entry.read) {
      tags.push(['r', url, 'read']);
    } else {
      tags.push(['r', url, 'write']);
    }
  }
  return tags;
}

/**
 * Sign and publish a NIP-65 kind:10002 relay list event, then invalidate the
 * local relayListCache entry for the user so subsequent outbox/inbox lookups
 * pick up the updated relays immediately.
 */
export async function publishNip65RelayList(
  ndk: NDK,
  entries: Nip65RelayEntry[],
  userPubkey?: string
): Promise<NDKEvent> {
  const tags = buildNip65Tags(entries);
  if (tags.length === 0) {
    throw new Error('At least one valid wss:// relay with Read or Write enabled is required.');
  }
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to publish your relay list.');
  }

  const event = new NDKEvent(ndk);
  event.kind = 10002;
  event.content = '';
  event.tags = tags;

  await event.sign();
  await event.publish();

  const pk = userPubkey || event.pubkey;
  if (pk) {
    relayListCache.invalidate(pk);
  }
  return event;
}

/**
 * Fetch NIP-11 relay information document (`Accept: application/nostr+json`)
 * and measure HTTP round-trip time.
 */
export async function fetchNip11RelayInfo(
  wssUrl: string,
  timeoutMs = 4000
): Promise<Nip11RelayInfo> {
  const normalized = normalizeWssRelayUrl(wssUrl);
  if (!normalized) {
    return { ok: false, rttMs: 0, error: 'Invalid wss:// URL' };
  }

  const httpUrl = normalized.replace(/^wss:\/\//, 'https://');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();

  try {
    const res = await fetch(httpUrl, {
      headers: { Accept: 'application/nostr+json' },
      signal: controller.signal
    });
    const rttMs = Math.round(performance.now() - start);
    if (!res.ok) {
      return { ok: false, rttMs, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return {
      ok: true,
      rttMs,
      name: typeof data.name === 'string' ? data.name : undefined,
      description: typeof data.description === 'string' ? data.description : undefined,
      software: typeof data.software === 'string' ? data.software : undefined,
      version: typeof data.version === 'string' ? data.version : undefined,
      supported_nips: Array.isArray(data.supported_nips)
        ? data.supported_nips.filter((n: unknown): n is number => typeof n === 'number')
        : undefined,
      limitation:
        data.limitation && typeof data.limitation === 'object'
          ? {
              auth_required: Boolean(data.limitation.auth_required),
              payment_required: Boolean(data.limitation.payment_required),
              max_message_length:
                typeof data.limitation.max_message_length === 'number'
                  ? data.limitation.max_message_length
                  : undefined
            }
          : undefined
    };
  } catch (err) {
    const rttMs = Math.round(performance.now() - start);
    return {
      ok: false,
      rttMs,
      error: err instanceof Error ? err.message : 'Request failed'
    };
  } finally {
    clearTimeout(timer);
  }
}
