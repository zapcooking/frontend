/**
 * Server-side zap.cooking handle directory.
 *
 * Members get @zap.cooking names, which live in Pantry, plus a few static
 * names kept here. Pantry answers for one name or one account at a time, so
 * each lookup asks for exactly that and is cached for a short while. Shared
 * by /.well-known/nostr.json, /api/nip05/name and the vanity-URL routes
 * (`zap.cooking/<handle>/<slug>`).
 */

// The only source of static names: `static/.well-known/nostr.json` used to
// carry a copy, and Cloudflare Pages served that file before the route
// below ever ran — so member names from pantry never reached NIP-05 clients.
export const STATIC_NAMES: Record<string, string> = {
  jack: 'c5fb6ecc876e0458e3eca9918e370cbcd376901c58460512fe537a46e58c38bb',
  _: '319ad3e790634dbe86f14db9c2995b26ee3c6228be55f89c4c7fea9acc01d50a',
  seth: 'a723805cda67251191c8786f4da58f797e6977582301354ba8e91bcb0342dc9c',
  daniel: 'ee6ea13ab9fe5c4a68eaf9b1a34fe014a66b40117c50ee2a614f4cda959b6e74',
  mishroom: 'f6f30bb15f46869271c245e352921fffc1eef5776d286e3e4894e0ae905a1ad5'
};

const PANTRY = 'https://pantry.zap.cooking';
const PANTRY_TIMEOUT_MS = 4000;
const FOUND_TTL_MS = 5 * 60 * 1000;
/** Short, so a name works soon after it's claimed. */
const NONE_TTL_MS = 60 * 1000;
const MAX_CACHED = 1000;

const NAME_RE = /^[a-z0-9-_.]{1,30}$/;
const PUBKEY_RE = /^[0-9a-f]{64}$/;

/** `value` is null when there is none. `ok: false` means Pantry couldn't say. */
export type Lookup = { ok: true; value: string | null } | { ok: false };

const cache = new Map<string, { value: string | null; until: number }>();
const inFlight = new Map<string, Promise<Lookup>>();

function remembered(key: string): Lookup | undefined {
  const hit = cache.get(key);
  return hit && Date.now() < hit.until ? { ok: true, value: hit.value } : undefined;
}

/** Ask Pantry once per key at a time, and remember answers but never failures. */
function cached(key: string, ask: () => Promise<string | null>): Promise<Lookup> {
  const known = remembered(key);
  if (known) return Promise.resolve(known);

  let pending = inFlight.get(key);
  if (!pending) {
    pending = ask()
      .then((value): Lookup => {
        if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string);
        cache.set(key, { value, until: Date.now() + (value ? FOUND_TTL_MS : NONE_TTL_MS) });
        return { ok: true, value };
      })
      .catch((e): Lookup => {
        console.error('[NIP-05] Pantry lookup failed:', e instanceof Error ? e.message : e);
        return { ok: false };
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

/** The account that has this zap.cooking name. Built-in names win. */
export async function lookupPubkey(handle: string): Promise<Lookup> {
  const name = handle.trim().toLowerCase();
  if (!NAME_RE.test(name)) return { ok: true, value: null };
  if (Object.hasOwn(STATIC_NAMES, name)) return { ok: true, value: STATIC_NAMES[name] };

  return cached(`name:${name}`, async () => {
    const res = await fetch(`${PANTRY}/.well-known/nostr.json?name=${encodeURIComponent(name)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PANTRY_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const names = (await res.json())?.names;
    if (!names || typeof names !== 'object') throw new Error('no names in the answer');
    const pubkey = names[name];
    return typeof pubkey === 'string' && PUBKEY_RE.test(pubkey) ? pubkey : null;
  });
}

/** What's known about an account's name without asking Pantry, if anything. */
export function knownName(pubkey: string): Lookup | undefined {
  const builtIn = Object.entries(STATIC_NAMES).find(([name, pk]) => name !== '_' && pk === pubkey);
  return builtIn ? { ok: true, value: builtIn[0] } : remembered(`pubkey:${pubkey}`);
}

/**
 * The zap.cooking name this account has. One account at a time: Pantry's full list
 * of members' names is never published.
 */
export async function lookupName(pubkey: string, apiSecret: string | undefined): Promise<Lookup> {
  if (!PUBKEY_RE.test(pubkey)) return { ok: true, value: null };
  const known = knownName(pubkey);
  if (known) return known;

  return cached(`pubkey:${pubkey}`, async () => {
    if (!apiSecret) throw new Error('RELAY_API_SECRET not configured');
    const res = await fetch(`${PANTRY}/api/nip05/${pubkey}`, {
      headers: { Authorization: `Bearer ${apiSecret}` },
      signal: AbortSignal.timeout(PANTRY_TIMEOUT_MS)
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`status ${res.status}`);
    const name = (await res.json())?.username;
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('no name in the answer');
    // A built-in name belongs to its own account, whatever Pantry has.
    return Object.hasOwn(STATIC_NAMES, name) ? null : name;
  });
}

/** Tests only. */
export function resetHandleDirectoryForTests(): void {
  cache.clear();
  inFlight.clear();
}
