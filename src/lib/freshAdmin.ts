/**
 * Who is in Fresh, for /admin/fresh. The feed relay answers these requests
 * (NIP-86, signed by one of its admins); the website only shows the answers.
 *
 * Two things to know before changing this:
 *  - Adding someone on the relay also lifts their block. So a blocked person is
 *    never added here, and the blocked list is read again right before an add.
 *  - The browser can't always read the relay's "not allowed" answer, so that looks
 *    the same as a relay that's down. Every failure is one `FreshRelayError`.
 */
import { verifyEvent } from 'nostr-tools/pure';
import { readTarget } from '$lib/hiddenList';
import { TRUST_URL, chunk, parseTrustResponse } from '$lib/reads/authorTrust';
import { PROFILE_RELAYS } from '$lib/reads/authorTrustClient';
import { unionKeyed, type NostrEvent } from '$lib/relayCollect';

export const FRESH_ADMIN_URL = 'https://feed.zap.cooking/';
export const FRESH_TIMEOUT_MS = 15_000;
export const MAX_NOTE = 200;

const HEX64 = /^[0-9a-f]{64}$/;

export type PersonProblem = 'post' | 'unknown';

/** An npub, nprofile, profile link or hex key. Bare hex is always an account here. */
export function readPerson(text: string): { pubkey: string } | { problem: PersonProblem } {
  const target = readTarget(text);
  if (!('problem' in target)) {
    return target.type === 'account' ? { pubkey: target.value } : { problem: 'post' };
  }
  if (target.problem === 'needs-address') return { problem: 'post' };
  if (target.problem === 'unclear') {
    const hex = text
      .split(/[/?#\s]+/)
      .map((part) => part.replace(/^nostr(?::|%3a)/i, '').toLowerCase())
      .find((part) => HEX64.test(part));
    if (hex) return { pubkey: hex };
  }
  return { problem: 'unknown' };
}

/** Where a place on a list comes from. `by` is the admin's key. */
export interface ListSource {
  from: 'button' | 'signed-list' | 'built-in' | 'other';
  by?: string;
  note: string;
  /** Whether the cook was in Fresh already when they were added here, if that was saved. */
  wasIn?: boolean;
}

export interface ListedPerson {
  pubkey: string;
  sources: ListSource[];
}

/** What is saved with each add. The Progress tab will count from the first part. */
export function addRecord(wasIn: boolean, note: string): string {
  const clean = note.replace(/[;\s]+/g, ' ').trim();
  return `[already in Fresh: ${wasIn ? 'yes' : 'no'}] ${clean}`;
}

/** The relay joins every source of one person: `seed:cooks (seed file); nip86:<key> (note)`. */
export function readSources(reason: string): ListSource[] {
  return reason.split(/; (?=(?:seed|nip51|nip86):)/).map((part) => {
    const [, kind, rest, note = ''] = /^(seed|nip51|nip86):(\S*)(?: \((.*)\))?$/s.exec(part) ?? [];
    if (kind === 'seed') return { from: 'built-in', note: '' };
    if (kind === 'nip51') return { from: 'signed-list', by: rest, note: '' };
    if (kind === 'nip86') {
      const saved = /^\[already in Fresh: (yes|no)\] ?(.*)$/s.exec(note);
      if (saved) return { from: 'button', by: rest, note: saved[2], wasIn: saved[1] === 'yes' };
      return { from: 'button', by: rest, note };
    }
    return { from: 'other', note: part };
  });
}

export class FreshRelayError extends Error {}

/** Returns the Authorization header for this exact request (NIP-98). */
export type SignRequest = (opts: {
  method: string;
  url: string;
  bodyString: string;
}) => Promise<string>;

/** fetch, with the wait covering the whole answer and not only its first byte. */
async function fetchJson(url: string, init: RequestInit): Promise<{ ok: boolean; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FRESH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, cache: 'no-store', signal: controller.signal });
    return { ok: res.ok, body: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

async function askRelay(sign: SignRequest, method: string, params: string[]): Promise<unknown> {
  try {
    const body = JSON.stringify({ method, params });
    const Authorization = await sign({ method: 'POST', url: FRESH_ADMIN_URL, bodyString: body });
    const answer = await fetchJson(FRESH_ADMIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/nostr+json+rpc', Authorization },
      body
    });
    const { result, error } = (answer.body ?? {}) as { result?: unknown; error?: unknown };
    if (!answer.ok || error || result === undefined || result === null) throw new Error();
    return result;
  } catch {
    // Never pass on the relay's text or the signer's: neither belongs on screen or in a log.
    throw new FreshRelayError();
  }
}

async function askList(sign: SignRequest, method: string): Promise<ListedPerson[]> {
  const rows = await askRelay(sign, method, []);
  // A list with an unreadable row could hide a block, so it doesn't count as an answer.
  if (!Array.isArray(rows)) throw new FreshRelayError();
  return rows.map((row: { pubkey?: unknown; reason?: unknown } | null) => {
    if (typeof row?.pubkey !== 'string' || !HEX64.test(row.pubkey)) throw new FreshRelayError();
    return {
      pubkey: row.pubkey,
      sources: readSources(typeof row.reason === 'string' ? row.reason : '')
    };
  });
}

export const askPicked = (sign: SignRequest) => askList(sign, 'listallowedpubkeys');
export const askBlocked = (sign: SignRequest) => askList(sign, 'listbannedpubkeys');

/** Whether someone is in Fresh right now. Not signed and never cached. */
export async function askInFresh(pubkey: string): Promise<boolean> {
  try {
    const { ok, body } = await fetchJson(TRUST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubkeys: [pubkey] })
    });
    const trusted = ok ? parseTrustResponse(body, [pubkey]) : null;
    if (!trusted) throw new Error();
    return trusted.has(pubkey);
  } catch {
    throw new FreshRelayError();
  }
}

export type AddResult =
  | { outcome: 'added'; wasIn: boolean }
  /** Blocked since the page loaded. Nothing was sent. */
  | { outcome: 'blocked'; blocked: ListedPerson[] }
  /** Couldn't check first, so nothing was sent. */
  | { outcome: 'not-sent' }
  /** Sent, but no clear yes came back: it may or may not have been saved. */
  | { outcome: 'unclear' };

/** Checks again, then adds. "added" only when the relay says yes. */
export async function addToFresh(
  sign: SignRequest,
  pubkey: string,
  note: string
): Promise<AddResult> {
  let wasIn: boolean;
  try {
    const [blocked, inFresh] = await Promise.all([askBlocked(sign), askInFresh(pubkey)]);
    if (blocked.some((p) => p.pubkey === pubkey)) return { outcome: 'blocked', blocked };
    wasIn = inFresh;
  } catch {
    return { outcome: 'not-sent' };
  }
  try {
    const result = await askRelay(sign, 'allowpubkey', [pubkey, addRecord(wasIn, note)]);
    return result === true ? { outcome: 'added', wasIn } : { outcome: 'unclear' };
  } catch {
    return { outcome: 'unclear' };
  }
}

export interface PersonProfile {
  name: string;
  picture: string | null;
}

function readProfile(event: NostrEvent): PersonProfile | null {
  try {
    const { display_name, name, picture } = JSON.parse(event.content);
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    return {
      name: text(display_name) || text(name),
      picture: /^https?:\/\//i.test(text(picture)) ? text(picture) : null
    };
  } catch {
    return null;
  }
}

const isSigned = (e: NostrEvent) => {
  try {
    return verifyEvent(e as Parameters<typeof verifyEvent>[0]);
  } catch {
    return false;
  }
};

/** Names and pictures. Never ask this for someone who is blocked. */
export async function askProfiles(pubkeys: string[]): Promise<Map<string, PersonProfile>> {
  const asked = new Set(pubkeys);
  const subs = Object.fromEntries(
    chunk(pubkeys, 100).map((authors, i) => [
      `p${i}`,
      { kinds: [0], authors, limit: authors.length * 2 }
    ])
  );
  const { events } = await unionKeyed(PROFILE_RELAYS, subs, { timeoutMs: 4000 });
  const newest = new Map<string, NostrEvent>();
  for (const e of Object.values(events).flat()) {
    if (e.kind !== 0 || !asked.has(e.pubkey)) continue;
    if (e.created_at <= (newest.get(e.pubkey)?.created_at ?? -1) || !isSigned(e)) continue;
    newest.set(e.pubkey, e);
  }
  const out = new Map<string, PersonProfile>();
  for (const [pubkey, e] of newest) {
    const profile = readProfile(e);
    if (profile) out.set(pubkey, profile);
  }
  return out;
}
