import { browser } from '$app/environment';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

const BLOSSOM_AUTH_KIND = 24242;
const SERVER_LIST_KIND = 10063;
const SERVER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const UPLOAD_TIMEOUT_MS = 30_000;
const MIRROR_PREF_KEY = 'nostrcooking_blossom_mirror_v1';

export const RECOMMENDED_BLOSSOM_SERVERS = [
  'https://blossom.primal.net',
  'https://cdn.satellite.earth',
  'https://blossom.band'
] as const;

export interface BlossomBlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type?: string;
  uploaded?: number;
}

interface CacheEntry {
  servers: string[];
  expiresAt: number;
}

const serverCache = new Map<string, CacheEntry>();

export function normalizeBlossomServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `https://${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

export function buildBlossomServerListTags(servers: string[]): string[][] {
  const seen = new Set<string>();
  const tags: string[][] = [];
  for (const s of servers) {
    const url = normalizeBlossomServerUrl(s);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    tags.push(['server', url]);
  }
  return tags;
}

export function getBlossomMirrorEnabled(): boolean {
  if (!browser) return true;
  try {
    const raw = localStorage.getItem(MIRROR_PREF_KEY);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

export function setBlossomMirrorEnabled(enabled: boolean): void {
  if (!browser) return;
  try {
    localStorage.setItem(MIRROR_PREF_KEY, String(enabled));
  } catch {
    // ignore storage errors
  }
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function buildAuthHeader(
  ndk: NDK,
  verb: 'upload' | 'list' | 'delete',
  fileHash?: string
): Promise<string> {
  const event = new NDKEvent(ndk);
  event.kind = BLOSSOM_AUTH_KIND;
  event.content =
    verb === 'upload' ? 'Upload file' : verb === 'delete' ? 'Delete file' : 'List files';
  event.created_at = Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ['t', verb],
    ['expiration', String(event.created_at + 300)]
  ];
  if (fileHash) tags.push(['x', fileHash]);
  event.tags = tags;

  await Promise.race([
    event.sign(),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error('Signing timed out — approve the request in your signer.')),
        60_000
      )
    )
  ]);

  return `Nostr ${btoa(JSON.stringify(event.rawEvent()))}`;
}

/**
 * Fetch the user's Blossom server list from their kind:10063 event.
 * Results are cached per pubkey for 5 minutes to avoid redundant relay queries.
 */
export async function fetchBlossomServers(
  ndk: NDK,
  pubkey: string,
  forceRefresh = false
): Promise<string[]> {
  if (!browser) return [];

  if (!forceRefresh) {
    const cached = serverCache.get(pubkey);
    if (cached && cached.expiresAt > Date.now()) return cached.servers;
  }

  try {
    const event = await ndk.fetchEvent({
      kinds: [SERVER_LIST_KIND as any],
      authors: [pubkey]
    });
    const servers = (event?.tags ?? [])
      .filter((t) => t[0] === 'server' && t[1]?.startsWith('https://'))
      .map((t) => normalizeBlossomServerUrl(t[1]))
      .filter((u): u is string => Boolean(u));
    serverCache.set(pubkey, { servers, expiresAt: Date.now() + SERVER_CACHE_TTL_MS });
    return servers;
  } catch {
    return [];
  }
}

/**
 * Publish the user's BUD-03 Blossom server list (kind:10063) and refresh cache.
 */
export async function publishBlossomServers(
  ndk: NDK,
  servers: string[],
  userPubkey?: string
): Promise<NDKEvent> {
  if (!ndk.signer) {
    throw new Error('Sign in with a Nostr signer to save Blossom servers.');
  }
  const tags = buildBlossomServerListTags(servers);
  const event = new NDKEvent(ndk);
  event.kind = SERVER_LIST_KIND;
  event.content = '';
  event.tags = tags;

  await event.sign();
  await event.publish();

  const normalized = tags.map((t) => t[1]);
  const pk = userPubkey || event.pubkey;
  if (pk) {
    serverCache.set(pk, { servers: normalized, expiresAt: Date.now() + SERVER_CACHE_TTL_MS });
  }
  return event;
}

/**
 * BUD-04 mirror: ask a secondary Blossom server to fetch a blob from `sourceUrl`,
 * falling back to direct `PUT /upload` if `/mirror` is unsupported (404/405/501).
 */
export async function mirrorToBlossomServer(
  server: string,
  sourceUrl: string,
  authorization: string,
  file?: File
): Promise<boolean> {
  const normalized = normalizeBlossomServerUrl(server);
  if (!normalized) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const mirrorRes = await fetch(`${normalized}/mirror`, {
      method: 'PUT',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ url: sourceUrl }),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (mirrorRes.ok) return true;

    if (file && (mirrorRes.status === 404 || mirrorRes.status === 405 || mirrorRes.status === 501)) {
      const uploadController = new AbortController();
      const uploadTimer = setTimeout(() => uploadController.abort(), UPLOAD_TIMEOUT_MS);
      try {
        const upRes = await fetch(`${normalized}/upload`, {
          method: 'PUT',
          body: file,
          headers: { Authorization: authorization, 'Content-Type': file.type },
          signal: uploadController.signal
        });
        return upRes.ok;
      } finally {
        clearTimeout(uploadTimer);
      }
    }
    return false;
  } catch {
    clearTimeout(timer);
    return false;
  }
}

/**
 * List uploaded blobs on a Blossom server (BUD-02 `GET /list/<pubkey>`).
 */
export async function listBlossomBlobs(
  ndk: NDK,
  server: string,
  pubkey: string
): Promise<BlossomBlobDescriptor[]> {
  const normalized = normalizeBlossomServerUrl(server);
  if (!normalized || !pubkey) return [];

  const headers: Record<string, string> = {};
  if (ndk.signer) {
    try {
      headers.Authorization = await buildAuthHeader(ndk, 'list');
    } catch {
      // Some Blossom servers allow unauthenticated /list/<pubkey>
    }
  }

  const res = await fetch(`${normalized}/list/${pubkey}`, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data.filter(
    (item): item is BlossomBlobDescriptor =>
      item && typeof item.url === 'string' && typeof item.sha256 === 'string'
  );
}

/**
 * Delete a blob from a Blossom server (BUD-02 `DELETE /<sha256>`).
 */
export async function deleteBlossomBlob(
  ndk: NDK,
  server: string,
  sha256: string
): Promise<void> {
  const normalized = normalizeBlossomServerUrl(server);
  if (!normalized) throw new Error('Invalid Blossom server URL');
  const authorization = await buildAuthHeader(ndk, 'delete', sha256);
  const res = await fetch(`${normalized}/${sha256}`, {
    method: 'DELETE',
    headers: { Authorization: authorization }
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text || 'Delete failed'}`);
  }
}

/**
 * Upload a file to the first responding Blossom server (BUD-01).
 * Tries each server in order; when BUD-04 mirroring is enabled and secondary
 * servers are configured, mirrors the uploaded blob to remaining servers in
 * the background (best-effort, non-blocking).
 */
export async function uploadWithBlossom(
  ndk: NDK,
  file: File,
  servers: string[],
  options?: { mirror?: boolean }
): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hash = await sha256Hex(buffer);
  const authorization = await buildAuthHeader(ndk, 'upload', hash);

  let lastError: unknown;
  for (let i = 0; i < servers.length; i++) {
    const server = normalizeBlossomServerUrl(servers[i]) || servers[i].replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetch(`${server}/upload`, {
        method: 'PUT',
        body: file,
        headers: { Authorization: authorization, 'Content-Type': file.type },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${text}`);
      }

      const data = await response.json();
      if (data?.url) {
        const shouldMirror = options?.mirror ?? getBlossomMirrorEnabled();
        const secondaries = servers.slice(i + 1);
        if (shouldMirror && secondaries.length > 0) {
          void Promise.allSettled(
            secondaries.map((s) => mirrorToBlossomServer(s, data.url, authorization, file))
          );
        }
        return data.url;
      }
      throw new Error('No URL in Blossom response');
    } catch (e) {
      clearTimeout(timer);
      console.warn(`[Blossom] Upload to ${server} failed:`, e);
      lastError = e;
    }
  }

  throw lastError ?? new Error('All Blossom servers failed');
}
