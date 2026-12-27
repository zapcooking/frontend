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

/** One source as the relay names it (`seed:cooks`, `nip51:<key>`, `nip86:<key>`), with its note. */
export function readSource(source: string, note: string): ListSource {
  const [, kind, rest] = /^(seed|nip51|nip86):(\S*)$/.exec(source) ?? [];
  if (kind === 'seed') return { from: 'built-in', note: '' };
  if (kind === 'nip51') return { from: 'signed-list', by: rest, note: '' };
  if (kind === 'nip86') {
    const saved = /^\[already in Fresh: (yes|no)\] ?(.*)$/s.exec(note);
    if (saved) return { from: 'button', by: rest, note: saved[2], wasIn: saved[1] === 'yes' };
    return { from: 'button', by: rest, note };
  }
  return { from: 'other', note: note ? `${source} (${note})` : source };
}

/** The relay joins every source of one person: `seed:cooks (seed file); nip86:<key> (note)`. */
export function readSources(reason: string): ListSource[] {
  return reason.split(/; (?=(?:seed|nip51|nip86):)/).map((part) => {
    const [, source = part, note = ''] =
      /^((?:seed|nip51|nip86):\S*)(?: \((.*)\))?$/s.exec(part) ?? [];
    return readSource(source, note);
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

/** Never passes on the relay's text or the signer's: neither belongs on screen or in a log. */
async function signedPost(
  sign: SignRequest,
  url: string,
  contentType: string,
  body: string
): Promise<unknown> {
  try {
    const Authorization = await sign({ method: 'POST', url, bodyString: body });
    const headers = { 'Content-Type': contentType, Authorization };
    const answer = await fetchJson(url, { method: 'POST', headers, body });
    if (answer.ok) return answer.body;
  } catch {
    // Said below, like every other failure.
  }
  throw new FreshRelayError();
}

async function askRelay(sign: SignRequest, method: string, params: string[]): Promise<unknown> {
  const body = JSON.stringify({ method, params });
  const answer = await signedPost(sign, FRESH_ADMIN_URL, 'application/nostr+json+rpc', body);
  const { result, error } = (answer ?? {}) as { result?: unknown; error?: unknown };
  if (error || result === undefined || result === null) throw new FreshRelayError();
  return result;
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

export const FRESH_PEOPLE_URL = 'https://feed.zap.cooking/admin/people';
export const PEOPLE_PAGE = 50;
export const TIER_LISTS = ['t1', 't3', 't2', 'blocked'] as const;
export type TierList = (typeof TIER_LISTS)[number];

export interface TierReason {
  /** admin, member, recipe-author, client+recipe, client+curator, picked, followed or blocked. */
  type: string;
  source?: string;
  note?: string;
  /** Seconds, only when the relay knows it. */
  added_at?: number;
  /** Who follows them: at most 12, out of `count`. */
  by?: { pubkey: string; name?: string }[];
  count?: number;
}

export interface TierPerson {
  pubkey: string;
  list: TierList;
  name?: string;
  picture?: string;
  reasons: TierReason[];
}

export interface TierPage {
  /** How many people each whole list has. */
  totals: Record<TierList, number>;
  /** How many match the search, over all pages. */
  found: number;
  people: TierPerson[];
}

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isKey = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isText = (v: unknown) => v === undefined || typeof v === 'string';

function isReason(value: unknown): value is TierReason {
  const r = value as TierReason | null;
  return (
    typeof r?.type === 'string' &&
    isText(r.source) &&
    isText(r.note) &&
    (r.added_at === undefined || isCount(r.added_at)) &&
    (r.count === undefined || isCount(r.count)) &&
    (r.by === undefined ||
      (Array.isArray(r.by) && r.by.every((f) => isKey(f?.pubkey) && isText(f.name))))
  );
}

/**
 * One page of a list, with every reason (feed relay, POST /admin/people).
 * T1 shows who is a member: never keep, log or send on what this returns.
 */
export async function askTier(
  sign: SignRequest,
  list: TierList,
  { search = '', offset = 0, limit = PEOPLE_PAGE } = {}
): Promise<TierPage> {
  const body = JSON.stringify({ list, search, offset, limit });
  const answer = await signedPost(sign, FRESH_PEOPLE_URL, 'application/json', body);
  const { totals, found, people } = (answer ?? {}) as Partial<TierPage>;
  const whole =
    !!totals &&
    TIER_LISTS.every((name) => isCount(totals[name])) &&
    isCount(found) &&
    Array.isArray(people) &&
    people.every(
      (p) =>
        isKey(p?.pubkey) &&
        p.list === list &&
        isText(p.name) &&
        isText(p.picture) &&
        Array.isArray(p.reasons) &&
        p.reasons.every(isReason)
    );
  // Part of an answer isn't shown as a whole one.
  if (!whole) throw new FreshRelayError();
  return { totals, found, people };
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
