import { browser } from '$app/environment';

export interface ParsedNip05 {
  name: string;
  domain: string;
  normalized: string;
}

interface CacheEntry {
  verified: boolean;
  expiresAt: number;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const verifyCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<boolean>>();

/**
 * Parse a NIP-05 identifier (`user@domain.tld` or `_@domain.tld` or `domain.tld`).
 */
export function parseNip05Identifier(raw: string | undefined | null): ParsedNip05 | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  let name = '_';
  let domain = trimmed;
  if (trimmed.includes('@')) {
    const parts = trimmed.split('@');
    if (parts.length !== 2) return null;
    name = parts[0].trim() || '_';
    domain = parts[1].trim();
  }

  if (!/^[a-z0-9._-]+$/i.test(name)) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) return null;

  return {
    name,
    domain,
    normalized: `${name}@${domain}`
  };
}

/**
 * Format a NIP-05 identifier cleanly for display (strips leading `_@`).
 */
export function formatNip05Display(raw: string | undefined | null): string {
  const parsed = parseNip05Identifier(raw);
  if (!parsed) return '';
  return parsed.name === '_' ? parsed.domain : parsed.normalized;
}

function cacheKey(nip05: string, pubkey: string): string {
  return `${nip05.toLowerCase()}::${pubkey.toLowerCase()}`;
}

export function getCachedNip05Status(
  nip05: string | undefined | null,
  pubkey: string | undefined | null
): boolean | null {
  if (!nip05 || !pubkey) return null;
  const parsed = parseNip05Identifier(nip05);
  if (!parsed) return false;
  const entry = verifyCache.get(cacheKey(parsed.normalized, pubkey));
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    verifyCache.delete(cacheKey(parsed.normalized, pubkey));
    return null;
  }
  return entry.verified;
}

function setCached(key: string, verified: boolean): void {
  if (verifyCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = verifyCache.keys().next().value;
    if (oldest !== undefined) verifyCache.delete(oldest);
  }
  verifyCache.set(key, { verified, expiresAt: Date.now() + CACHE_TTL_MS });
}

/**
 * Verify a NIP-05 identifier against `https://<domain>/.well-known/nostr.json?name=<name>`.
 * Uses in-memory TTL caching and inflight deduplication so feed scrolling never spams requests.
 */
export async function verifyNip05(
  nip05: string | undefined | null,
  pubkey: string | undefined | null,
  timeoutMs = 3000
): Promise<boolean> {
  if (!browser || !nip05 || !pubkey) return false;
  const parsed = parseNip05Identifier(nip05);
  if (!parsed) return false;

  const targetPubkey = pubkey.trim().toLowerCase();
  const key = cacheKey(parsed.normalized, targetPubkey);

  const cached = getCachedNip05Status(parsed.normalized, targetPubkey);
  if (cached !== null) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://${parsed.domain}/.well-known/nostr.json?name=${encodeURIComponent(parsed.name)}`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) {
        setCached(key, false);
        return false;
      }
      const json = await res.json();
      const mapped = json?.names?.[parsed.name];
      const verified =
        typeof mapped === 'string' && mapped.trim().toLowerCase() === targetPubkey;
      setCached(key, verified);
      return verified;
    } catch {
      setCached(key, false);
      return false;
    } finally {
      clearTimeout(timer);
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}

export function clearNip05Cache(): void {
  verifyCache.clear();
  inflight.clear();
}
