/**
 * The composer's note and poll drafts: kept on the device as you type,
 * pushed to the account's draft relays (NIP-37, kind 31234) when the
 * composer closes, caught up when it next opens, and on "Sync now".
 * See docs/handoffs/composer-feature-parity.md, slice C5.
 *
 * ONE DRAFT, ONE ID, FOR ITS WHOLE LIFE. A draft's id IS its d-tag, and
 * the local store is keyed by it, so there is never more than one copy of
 * a draft here and a push always replaces the relay copy rather than
 * adding one:
 * - an id is allocated when a draft first has content (never on open,
 *   never for an empty draft);
 * - editing, switching tabs, restoring and every push reuse it;
 * - a draft read from the relays keeps the d-tag it came with;
 * - posting or emptying a draft removes it here and queues a blank of its
 *   relay copy (the same d, newer, with nothing in it), so it cannot come
 *   back from a relay that still holds it.
 *
 * Notes go to the relays in Sidecar's shape (k=1, the inner event is the
 * note that would be published), so the same draft opens in either app.
 * Polls go as k=1068 with their options; the duration is not resolved
 * until the poll is posted.
 *
 * Pushing is gated on a fingerprint of the content: a draft whose content
 * has not changed since its last push is never sent again, so opening and
 * closing the composer sends nothing.
 */

import { writable } from 'svelte/store';
import { CLIENT_TAG_IDENTIFIER } from './consts';
import { ZAP_COOKING_HANDLER_ADDRESS } from './nip89';
import { askAgain, isUnapproved, type AskAgain } from './askAgain';

/** Keyed per account: one account's drafts are never pushed, or shown, as
 *  another's on a shared device. */
export const COMPOSER_DRAFTS_KEY = 'zapcooking_composer_drafts_v1';
/** Relay copies waiting to be blanked: d -> { k, at }. Survives a reload. */
export const COMPOSER_BLANKS_KEY = 'zapcooking_composer_draft_blanks_v1';
/** The relay wraps already opened, d → the version seen: each version of a
 *  draft is decrypted once, not on every open (one signer request each). */
export const COMPOSER_SEEN_KEY = 'zapcooking_composer_draft_seen_v1';

export const DRAFT_WRAP_KIND = 31234;
export const NOTE_KIND = 1;
export const POLL_KIND = 1068;
const TTL_SECS = 90 * 86400; // NIP-40 expiration, as Sidecar sets it
const NIP44_MAX_PLAINTEXT = 65535;
/** Reading the relays' wraps: a page asked for, a page that may have more
 *  behind it (a relay's own cap can be under the page asked for), and how
 *  far back to go, as Sidecar reads them. */
const WRAP_PAGE = 200;
const WRAP_PAGE_FULL = 50;
const WRAP_MAX_PAGES = 8;
/** `a` coordinates per NIP-09 deletion query. */
const NIP09_CHUNK = 100;

export type DraftKind = 'note' | 'poll';

export interface DraftMedia {
  url?: string;
  localId?: string;
  sourceUrl?: string;
  name?: string;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  dim?: string;
  memed?: boolean;
  memeRev?: number;
  quote?: string;
  isVideo?: boolean;
  alt?: string;
  [key: string]: unknown;
}

export interface ZapPollDraftSettings {
  enabled: boolean;
  minSats: number;
  maxSats?: number;
}

export interface PollDraft {
  options: string[];
  optionImages?: (string | undefined)[];
  multiple: boolean;
  ends?: { kind: string; secs?: number; at?: number };
  zapPoll?: ZapPollDraftSettings;
}

/** Where the relay copy is: its d-tag, kind, when it was sent, and what. */
export interface RelayPointer {
  d: string;
  k: number;
  at: number;
  sum: string;
  /** Of the words alone, without how it is sent. */
  words?: string;
  /** Links of the pictures a repair put back (see `readWithoutMedia`). An editor
   *  that was open meanwhile doesn't show them yet: see `restoredSince`. */
  restored?: string[];
}

/** How a draft will be sent, where that is not the usual way. All but the time to
 *  post goes with the relay copy (see `sendTags`). */
export interface SendChoices {
  pantryOnly?: true;
  /** The relays picked, when not all of them. */
  relays?: string[];
  sensitive?: true;
  /** When who sees it was last chosen, back to all relays included, and when the
   *  sensitive flag was (ms). Of two devices' choices the later one stands. */
  audienceAt?: number;
  sensitiveAt?: number;
  /** Unix seconds. This device only. */
  publishAt?: number;
}

/** In a draft's inner event: 'pantry', 'all' or 'relays', when, and the relays' URLs. */
const SEND_TAG = 'zapcooking-send';
/** 'on' or 'off', and when. With content-warning, which other apps know. */
const SENSITIVE_TAG = 'zapcooking-sensitive';

const narrowed = (send: SendChoices | undefined) => !!(send?.pantryOnly || send?.relays?.length);
export const audienceKey = (send: SendChoices | undefined) =>
  send?.pantryOnly ? 'pantry' : send?.relays?.length ? [...send.relays].sort().join(' ') : '';
/** What was chosen, without when; '' is the usual way. */
export const sendKey = (send: SendChoices | undefined) =>
  audienceKey(send) || send?.sensitive ? `${audienceKey(send)}|${send?.sensitive ? 'sensitive' : ''}` : '';

/** The choices as the relay copy carries them; none where none was ever made. */
function sendTags(send: SendChoices | undefined): string[][] {
  if (!send) return [];
  const tags: string[][] = [];
  if (narrowed(send) || send.audienceAt) {
    const to = send.pantryOnly ? 'pantry' : send.relays?.length ? 'relays' : 'all';
    tags.push([SEND_TAG, to, String(send.audienceAt || 0), ...(to === 'relays' ? send.relays! : [])]);
  }
  if (send.sensitive) tags.push(['content-warning', '']);
  if (send.sensitiveAt) tags.push([SENSITIVE_TAG, send.sensitive ? 'on' : 'off', String(send.sensitiveAt)]);
  return tags;
}

function sendFromTags(tags: string[][]): SendChoices | undefined {
  const [, to, at, ...urls] = tags.find((t) => t[0] === SEND_TAG) || [];
  const relays = urls.filter((u) => /^wss?:\/\//i.test(u));
  const flagAt = Number(tags.find((t) => t[0] === SENSITIVE_TAG)?.[2]);
  const send: SendChoices = {
    ...(to === 'pantry' ? { pantryOnly: true } : {}),
    ...(to === 'relays' && relays.length ? { relays } : {}),
    ...(Number(at) > 0 && (to !== 'relays' || relays.length) ? { audienceAt: Number(at) } : {}),
    ...(tags.some((t) => t[0] === 'content-warning') ? { sensitive: true } : {}),
    ...(flagAt > 0 ? { sensitiveAt: flagAt } : {})
  };
  return Object.keys(send).length ? send : undefined;
}

/** When it was made decides between two choices for one draft: the later stands. With
 *  no telling, the narrower one, the same on every device. */
function laterAudience(a: SendChoices, b: SendChoices): SendChoices {
  const by = (a.audienceAt || 0) - (b.audienceAt || 0);
  if (by) return by > 0 ? a : b;
  if (a.pantryOnly || b.pantryOnly) return a.pantryOnly ? a : b;
  if (!narrowed(a) || !narrowed(b)) return narrowed(a) ? a : b;
  return audienceKey(a) <= audienceKey(b) ? a : b;
}

/** Two sets of choices for one draft, on screen, stored or from relays. A copy that
 *  doesn't say (another app saved it) takes nothing away, or the note could go public.
 *  The time to post is the first one's. */
export function mergeSend(mine: SendChoices | undefined, other: SendChoices | undefined): SendChoices | undefined {
  const [a, b] = [mine || {}, other || {}];
  const who = laterAudience(a, b);
  const by = (a.sensitiveAt || 0) - (b.sensitiveAt || 0);
  const sensitive = by ? (by > 0 ? a : b).sensitive : a.sensitive || b.sensitive;
  const [audienceAt, sensitiveAt] = [
    Math.max(a.audienceAt || 0, b.audienceAt || 0),
    Math.max(a.sensitiveAt || 0, b.sensitiveAt || 0)
  ];
  const send: SendChoices = {
    ...(who.pantryOnly ? { pantryOnly: true } : {}),
    ...(who.relays?.length ? { relays: who.relays } : {}),
    ...(sensitive ? { sensitive: true } : {}),
    ...(audienceAt ? { audienceAt } : {}),
    ...(sensitiveAt ? { sensitiveAt } : {}),
    ...(a.publishAt ? { publishAt: a.publishAt } : {})
  };
  return Object.keys(send).length ? send : undefined;
}

export interface ComposerDraft {
  id: string;
  kind: DraftKind;
  text: string;
  media: DraftMedia[];
  poll: PollDraft | null;
  /** Device-local publishQueue entry replaced when this draft is posted or scheduled. */
  replacesUnsent?: string;
  send?: SendChoices;
  createdAt: number;
  updatedAt: number;
  relay?: RelayPointer;
}

export type DraftMap = Record<string, ComposerDraft>;
export type BlankEntry = {
  k: number;
  at: number;
  queuedAt?: number;
  /** Unix seconds when a blank wrap was accepted by at least one relay.
   *  When set, we stop retrying the blank publish but keep the cutoff until
   *  older wraps expire so a lagging relay cannot resurrect the draft. */
  sentAt?: number;
};
export type BlankMap = Record<string, BlankEntry>;

/** Retained acknowledged deletion cutoffs expire once older wraps (90d TTL) have expired. */
const BLANK_KEEP_SECS = TTL_SECS + 86400;

/** Newest relay timestamp (unix seconds) covered by a queued or acknowledged blank. */
export function blankCutoff(b: BlankEntry): number {
  return Math.max(b.at || 0, b.queuedAt || 0, b.sentAt || 0);
}

export function pruneExpiredBlanks(blanks: BlankMap, nowSecs: number): BlankMap {
  const next: BlankMap = {};
  for (const [id, entry] of Object.entries(blanks)) {
    if (!entry) continue;
    if (entry.sentAt && nowSecs - blankCutoff(entry) > BLANK_KEEP_SECS) continue;
    next[id] = entry;
  }
  return next;
}

// ── content ──────────────────────────────────────────────────────

const trimmed = (s: unknown) => (typeof s === 'string' ? s.trim() : '');

/** True while any attachment is still staged locally in browser IndexedDB. */
export function hasStagedMedia(media: DraftMedia[] | undefined): boolean {
  return (media || []).some((m) => !!m && !!m.localId && !m.url);
}

export function draftHasContent(d: Pick<ComposerDraft, 'text' | 'media' | 'poll'>): boolean {
  if (trimmed(d.text)) return true;
  if ((d.media || []).some((m) => m && (m.url || m.quote || m.localId))) return true;
  return (
    !!d.poll &&
    (d.poll.options.some((o) => trimmed(o)) ||
      (d.poll.optionImages || []).some((img) => typeof img === 'string' && img.trim().length > 0))
  );
}

/** A short fingerprint of what a person wrote and how it is to be sent; the push gate. */
export function contentSum(d: Pick<ComposerDraft, 'kind' | 'text' | 'media' | 'poll' | 'send'>): string {
  const pollPart = d.poll
    ? [
        d.poll.options.map(trimmed),
        !!d.poll.multiple,
        d.poll.ends || null,
        ...(d.poll.optionImages?.some(Boolean) ? [d.poll.optionImages.map((u) => trimmed(u))] : []),
        ...(d.poll.zapPoll?.enabled ? [d.poll.zapPoll] : [])
      ]
    : null;
  const src = JSON.stringify([
    d.kind,
    trimmed(d.text),
    (d.media || []).map((m) => {
      const ref =
        (m &&
          (m.url ||
            m.quote ||
            (m.localId ? `local:${m.localId}${m.memeRev ? `:m${m.memeRev}` : ''}` : ''))) ||
        '';
      return `${ref}|${(m && m.alt) || ''}`;
    }),
    pollPart,
    ...(sendKey(d.send) ? [sendKey(d.send)] : [])
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/** The same of the words alone. */
export const wordsSum = (d: Pick<ComposerDraft, 'kind' | 'text' | 'media' | 'poll'>): string =>
  contentSum({ kind: d.kind, text: d.text, media: d.media, poll: d.poll });

/** Written on here since its last push; how it is sent merges on its own. */
const wordsPending = (d: ComposerDraft): boolean =>
  !d.relay || hasStagedMedia(d.media) || (d.relay.words ?? d.relay.sum) !== wordsSum(d);

/** Changed since its last push (or never pushed), and worth pushing.
 *  A draft holding staged local pictures stays in this browser until its
 *  pictures are uploaded (at Post or via "Upload media now"). */
export function needsPush(d: ComposerDraft): boolean {
  return draftHasContent(d) && !hasStagedMedia(d.media) && (!d.relay || d.relay.sum !== contentSum(d));
}

/** Where a draft is, next to its copy on relays. 'stale': they have an older one.
 *  'pending': it goes there by itself. 'device': its pictures aren't uploaded yet. */
export function noteRelayState(d: ComposerDraft | undefined): 'synced' | 'stale' | 'pending' | 'device' {
  if (d?.relay) return d.relay.sum === contentSum(d) ? 'synced' : 'stale';
  return !d || hasStagedMedia(d.media) ? 'device' : 'pending';
}

export function newDraftId(nowMs: number, random: () => number = Math.random): string {
  const tail = Math.floor(random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  return `zapcooking-${Math.floor(nowMs / 1000)}-${tail}`;
}

// ── the local store (pure: maps in, maps out) ──────────────────────

export interface DraftFields {
  kind: DraftKind;
  text: string;
  media: DraftMedia[];
  poll: PollDraft | null;
  replacesUnsent?: string;
  /** Left out, the draft keeps what it has; undefined is the usual way. */
  send?: SendChoices;
}

/**
 * Write what is in the editor to the store.
 * - With content and no id: allocates the draft's one id.
 * - With content and an id: updates that draft (the id never changes).
 * - Emptied: removes the local copy and queues a blank of its relay copy.
 *   The id is still returned, so the open editor keeps working on the same
 *   draft: typing again re-creates it under the same id, not a new one.
 */
export function writeDraft(
  all: DraftMap,
  blanks: BlankMap,
  id: string | null,
  fields: DraftFields,
  nowMs: number,
  allocate: (nowMs: number) => string = newDraftId
): { all: DraftMap; blanks: BlankMap; id: string | null } {
  const nextAll = { ...all };
  const nextBlanks = { ...blanks };
  if (!draftHasContent(fields)) {
    if (id && nextAll[id]) {
      const gone = nextAll[id];
      delete nextAll[id];
      if (gone.relay) {
        nextBlanks[id] = { k: gone.relay.k, at: gone.relay.at, queuedAt: Math.floor(nowMs / 1000) };
      }
    }
    return { all: nextAll, blanks: nextBlanks, id };
  }
  const draftId = id || allocate(nowMs);
  const prev = nextAll[draftId];
  // Saving what is already there (opening it, switching tabs, Sync now) is
  // not an edit: it keeps its time, so an untouched draft is not shown as
  // "just now" and does not jump to the top of the list.
  const send = 'send' in fields ? mergeSend(fields.send, prev?.send) : prev?.send;
  const unchanged = !!prev && contentSum(prev) === contentSum({ ...fields, send });
  nextAll[draftId] = {
    id: draftId,
    ...fields,
    send,
    createdAt: prev ? prev.createdAt : nowMs,
    updatedAt: unchanged ? prev.updatedAt : nowMs,
    ...(prev && prev.relay ? { relay: prev.relay } : {})
  };
  // Written again after it was emptied: the queued blank would erase it.
  delete nextBlanks[draftId];
  return { all: nextAll, blanks: nextBlanks, id: draftId };
}

/** A draft posted or deleted: gone here, its relay copy queued to blank. */
export function removeDraft(
  all: DraftMap,
  blanks: BlankMap,
  id: string,
  nowMs: number = Date.now()
): { all: DraftMap; blanks: BlankMap } {
  const nextAll = { ...all };
  const nextBlanks = { ...blanks };
  const gone = nextAll[id];
  if (gone) {
    delete nextAll[id];
    if (gone.relay) {
      nextBlanks[id] = { k: gone.relay.k, at: gone.relay.at, queuedAt: Math.floor(nowMs / 1000) };
    }
  }
  return { all: nextAll, blanks: nextBlanks };
}

/** Newest first. */
export function listDrafts(all: DraftMap): ComposerDraft[] {
  return Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt);
}

// ── relay shapes ───────────────────────────────────────────────────

export interface CoreHelpers {
  /** SidecarCore.draftToEvent: the note a draft would publish, or null. */
  draftToEvent(draft: unknown, o: Record<string, unknown>): Record<string, unknown> | null;
  /** SidecarCore.draftFromEvent: { text, media, replyTo? } or null. */
  draftFromEvent(ev: unknown, selfPubkey: string): { text: string; media: DraftMedia[]; replyTo?: unknown } | null;
}

/** The inner event: what Post would publish from this draft, unsigned. */
export function buildInner(
  d: ComposerDraft,
  o: { core: CoreHelpers; selfPubkey: string; NT: unknown; nowSecs: number }
): Record<string, unknown> | null {
  // The app's client tag, with its NIP-89 handler, as on everything it
  // publishes.
  const client = ['client', CLIENT_TAG_IDENTIFIER, ZAP_COOKING_HANDLER_ADDRESS];
  if (d.kind === 'poll' && d.poll) {
    const tags: string[][] = [client];
    d.poll.options.forEach((label, i) => {
      if (trimmed(label)) tags.push(['option', `o${i + 1}`, label.trim()]);
    });
    tags.push(['polltype', d.poll.multiple ? 'multiplechoice' : 'singlechoice']);
    // The duration as chosen; resolved to endsAt only when it is posted.
    if (d.poll.ends) tags.push(['zc-ends', JSON.stringify(d.poll.ends)]);
    tags.push(...sendTags(d.send));
    return { kind: POLL_KIND, created_at: o.nowSecs, tags, content: trimmed(d.text) };
  }
  const inner = o.core.draftToEvent(
    { text: d.text, media: d.media },
    { selfPubkey: o.selfPubkey, NT: o.NT, now: o.nowSecs, clientTag: false }
  );
  if (!inner) return null;
  return { ...inner, tags: [client, ...((inner.tags as string[][]) || []), ...sendTags(d.send)] };
}

/**
 * Files the tags describe that the text never mentions. The phone apps keep a
 * draft's attachments only there, and add the links to the text when posting.
 */
function mediaOnlyInTags(ev: { content: string }, tags: string[][], core: CoreHelpers, selfPubkey: string): DraftMedia[] {
  const urls = tags
    .filter((t) => t[0] === 'imeta')
    .map((t) => t.find((slot) => slot.startsWith('url '))?.slice(4).trim() ?? '')
    .filter((url) => url && !ev.content.includes(url));
  if (!urls.length) return [];
  // Read as the text would be if it ended with them.
  const only = { kind: NOTE_KIND, content: urls.join('\n'), tags: tags.filter((t) => t[0] === 'imeta') };
  return core.draftFromEvent(only, selfPubkey)?.media ?? [];
}

/** The inner event back into a draft's fields; null when it is not one
 *  this composer can continue (a reply, or something else). */
export function parseInner(
  inner: unknown,
  k: number,
  o: { core: CoreHelpers; selfPubkey: string }
): DraftFields | null {
  if (!inner || typeof inner !== 'object') return null;
  const ev = inner as { kind?: unknown; content?: unknown; tags?: unknown };
  if (Number(ev.kind) !== k || typeof ev.content !== 'string' || !Array.isArray(ev.tags)) return null;
  const tags = (ev.tags as unknown[]).filter(
    (t): t is string[] => Array.isArray(t) && t.every((x) => typeof x === 'string')
  );
  const sent = sendFromTags(tags);
  const send = sent ? { send: sent } : {};
  if (k === POLL_KIND) {
    const options = tags.filter((t) => t[0] === 'option' && t[2]).map((t) => t[2]);
    while (options.length < 2) options.push('');
    const type = tags.find((t) => t[0] === 'polltype')?.[1];
    // Another app's draft may name a moment, or say nothing; the editor needs an answer.
    const endsAt = Number(tags.find((t) => t[0] === 'endsAt')?.[1]);
    let ends: PollDraft['ends'] = endsAt > 0 ? { kind: 'at', at: endsAt } : { kind: 'none' };
    try {
      const raw = tags.find((t) => t[0] === 'zc-ends')?.[1];
      const own = raw ? JSON.parse(raw) : null;
      if (typeof own?.kind === 'string') ends = own;
    } catch {
      /* unreadable: as if it said nothing */
    }
    return {
      kind: 'poll',
      text: ev.content,
      media: [],
      poll: { options, multiple: type === 'multiplechoice', ends },
      ...send
    };
  }
  if (k !== NOTE_KIND) return null;
  const note = o.core.draftFromEvent(ev, o.selfPubkey);
  // A reply is continued from the note it answers, not from here.
  if (!note || note.replyTo) return null;
  const media = [...(note.media || []), ...mediaOnlyInTags({ content: ev.content }, tags, o.core, o.selfPubkey)];
  return { kind: 'note', text: note.text, media, poll: null, ...send };
}

export function wrapTags(d: string, k: number, nowSecs: number): string[][] {
  return [
    ['d', d],
    ['k', String(k)],
    ['expiration', String(nowSecs + TTL_SECS)]
  ];
}

interface WrapEvent {
  id?: string;
  pubkey?: string;
  kind?: number;
  created_at: number;
  content: string;
  tags: string[][];
}

/**
 * The wraps that came back, down to the live drafts this composer writes:
 * the newest copy of each d (judged before anything is dropped, so an
 * older copy on a slow relay cannot bring back a deleted draft), then
 * the blanked and the expired dropped, and only k=1 and k=1068 kept.
 */
function newestByD(events: WrapEvent[], selfPubkey: string): Map<string, WrapEvent> {
  const byD = new Map<string, WrapEvent>();
  for (const ev of events || []) {
    if (!ev || ev.kind !== DRAFT_WRAP_KIND || ev.pubkey !== selfPubkey || !Array.isArray(ev.tags)) continue;
    const d = ev.tags.find((t) => t[0] === 'd')?.[1];
    if (typeof d !== 'string') continue;
    const cur = byD.get(d);
    if (!cur || ev.created_at > cur.created_at || (ev.created_at === cur.created_at && (ev.id || '') > (cur.id || ''))) {
      byD.set(d, ev);
    }
  }
  return byD;
}

export function liveWraps(events: WrapEvent[], selfPubkey: string, nowSecs: number): WrapEvent[] {
  const byD = newestByD(events, selfPubkey);
  const live: WrapEvent[] = [];
  for (const ev of byD.values()) {
    if (!ev.content) continue;
    const exp = Number(ev.tags.find((t) => t[0] === 'expiration')?.[1]);
    if (exp && exp <= nowSecs) continue;
    const k = Number(ev.tags.find((t) => t[0] === 'k')?.[1]);
    if (k !== NOTE_KIND && k !== POLL_KIND) continue;
    live.push(ev);
  }
  return live.sort((a, b) => b.created_at - a.created_at);
}

/** A draft deleted elsewhere: its d, and when (unix seconds). */
export interface GoneDraft {
  d: string;
  at: number;
}

/**
 * The drafts another app deleted, as these wraps show it: the newest copy
 * of a d is a blank (`content: ""`, NIP-37's delete, whatever its k).
 * iOS's delete (an encrypted, empty inner note) only shows once opened, so
 * it is caught at decrypt time instead.
 */
export function blankedWraps(events: WrapEvent[], selfPubkey: string): GoneDraft[] {
  const gone: GoneDraft[] = [];
  for (const [d, ev] of newestByD(events, selfPubkey)) {
    if (!ev.content) gone.push({ d, at: ev.created_at });
  }
  return gone;
}

/** What to say about drafts the signer didn't open; '' when there are none. */
export const unopenedText = (count = 0): string =>
  !count
    ? ''
    : count === 1
      ? "1 draft on your relays couldn't be opened. Sync now asks your signer again."
      : `${count} drafts on your relays couldn't be opened. Sync now asks your signer again.`;

/** Drafts deleted with NIP-09 (kind 5, `a` = 31234:<me>:<d>), newest per d.
 *  A relay that honors the deletion keeps neither the draft nor its blank,
 *  so this is the only sign left that it was deleted. */
export function nip09Deletions(events: WrapEvent[], selfPubkey: string): GoneDraft[] {
  const prefix = `${DRAFT_WRAP_KIND}:${selfPubkey}:`;
  const byD = new Map<string, number>();
  for (const ev of events || []) {
    if (!ev || ev.kind !== 5 || ev.pubkey !== selfPubkey || !Array.isArray(ev.tags)) continue;
    for (const t of ev.tags) {
      if (t[0] !== 'a' || typeof t[1] !== 'string' || !t[1].startsWith(prefix)) continue;
      const d = t[1].slice(prefix.length);
      byD.set(d, Math.max(byD.get(d) || 0, ev.created_at));
    }
  }
  return [...byD].map(([d, at]) => ({ d, at }));
}

export interface PulledDraft {
  d: string;
  k: number;
  at: number;
  fields: DraftFields;
  /** Opened before, by a version that left some pictures behind (readWithoutMedia):
   *  the links of those. One the text names was shown, so it isn't among them. */
  again?: string[];
}

/**
 * Relay drafts into the local store, keyed by d — so a draft is never
 * here twice. A local copy edited since its last push keeps the local
 * edit (it goes up on the next push); otherwise the newer relay copy
 * wins. A d queued for blanking is skipped only when the relay copy is
 * at or before the queued blank; a newer copy is another app's newer
 * draft, so the queued blank is dropped and the draft is merged.
 *
 * A draft deleted elsewhere (`gone`) after the copy held here is removed
 * here too — unless it was edited here since its last push, or holds
 * staged pictures: then the local edit wins and goes up again as before.
 */
export function mergeRemote(
  all: DraftMap,
  blanks: BlankMap,
  items: PulledDraft[],
  gone: GoneDraft[] = [],
  allocId: () => string = () => newDraftId(Date.now())
): { all: DraftMap; blanks: BlankMap; forked: Record<string, string> } {
  const next = { ...all };
  const nextBlanks = { ...blanks };
  const forked: Record<string, string> = {};
  for (const it of items) {
    const queued = nextBlanks[it.d];
    if (queued) {
      if (it.at <= blankCutoff(queued)) continue;
      delete nextBlanks[it.d];
    }
    const local = next[it.d];
    const words = wordsSum(it.fields);
    const relay: RelayPointer = { d: it.d, k: it.k, at: it.at, sum: contentSum(it.fields), words };
    // A warning with no time on it is another app's, as old as the copy it is in.
    const flagged = it.fields.send?.sensitive && !it.fields.send.sensitiveAt;
    const send = mergeSend(local?.send, flagged ? { ...it.fields.send, sensitiveAt: it.at * 1000 } : it.fields.send);
    if (local) {
      if (local.relay && local.relay.at >= it.at) {
        const have = new Set(local.media.map((m) => m?.url));
        const missing =
          local.relay.at === it.at ? it.fields.media.filter((m) => m.url && it.again?.includes(m.url) && !have.has(m.url)) : [];
        // Edited here since or not, it was never shown with these.
        if (missing.length) {
          const restored = missing.map((m) => m.url!);
          // Untouched here: as the relays have it, or their order alone would send it again.
          const media = wordsPending(local) ? withRestored(local.media, missing) : it.fields.media;
          next[it.d] = { ...local, media, relay: { ...relay, restored } };
        }
        continue;
      }
      if (wordsPending(local)) {
        if (words === wordsSum(local) && !hasStagedMedia(local.media)) {
          next[it.d] = { ...local, send, relay };
          continue;
        }
        // Concurrent edit on another device: keep the newer remote copy under
        // `it.d` and fork the unsynced local edit to a new draft id so the next
        // push never overwrites the remote version.
        let forkId = allocId();
        while (next[forkId] || nextBlanks[forkId]) forkId = allocId();
        next[forkId] = { ...local, id: forkId, send, relay: undefined };
        forked[it.d] = forkId;
      }
    }
    next[it.d] = {
      id: it.d,
      ...it.fields,
      ...(send ? { send } : {}),
      createdAt: local && !forked[it.d] ? local.createdAt : it.at * 1000,
      updatedAt:
        local && !forked[it.d] && local.updatedAt > it.at * 1000 ? local.updatedAt : it.at * 1000,
      relay
    };
  }
  for (const g of gone) {
    const local = next[g.d];
    if (!local || !local.relay) continue; // never on the relays: not the draft that was deleted
    if (wordsPending(local)) continue;
    if (local.relay.at >= g.at) continue; // saved again after the delete
    delete next[g.d];
  }
  return { all: next, blanks: nextBlanks, forked };
}

/** Pictures put back before the others, and never in front of a quote that leads. */
export function withRestored<T extends { quote?: string } | null>(media: T[], restored: T[]): T[] {
  const at = media.findIndex((m) => !m?.quote);
  const i = at < 0 ? media.length : at;
  return [...media.slice(0, i), ...restored, ...media.slice(i)];
}

/**
 * The pictures a repair added to a stored draft since an editor loaded or saved it
 * (`loadedSum`, its words then). None when anything else about it changed too.
 */
export function restoredSince(stored: ComposerDraft | undefined, loadedSum: string): DraftMedia[] {
  const urls = stored?.relay?.restored;
  if (!stored || !urls?.length) return [];
  const isRestored = (m: DraftMedia) => !!m?.url && urls.includes(m.url);
  const before = { ...stored, media: stored.media.filter((m) => !isRestored(m)) };
  return wordsSum(before) === loadedSum ? stored.media.filter(isRestored) : [];
}

// ── persistence ──────────────────────────────────────────────────

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

// The account whose drafts the store holds; '' is signed out (kept on the
// device, never synced).
let scope = '';
export function useDraftScope(pubkey: string): void {
  scope = pubkey || '';
}
export const draftScope = () => scope;
const scoped = (key: string, who = scope) => `${key}:${who || 'anon'}`;

export const loadDrafts = (who = scope): DraftMap => readJson<DraftMap>(scoped(COMPOSER_DRAFTS_KEY, who), {});
export const loadBlanks = (who = scope): BlankMap => readJson<BlankMap>(scoped(COMPOSER_BLANKS_KEY, who), {});

/** A wrap version already opened; `retryAt` set when opening it failed, `media`
 *  when it was read with the pictures that only its tags name. */
export type SeenMap = Record<string, { at: number; retryAt?: number; media?: true }>;
export const loadSeen = (who = scope): SeenMap => readJson<SeenMap>(scoped(COMPOSER_SEEN_KEY, who), {});
function storeSeen(seen: SeenMap, who = scope): void {
  try {
    localStorage.setItem(scoped(COMPOSER_SEEN_KEY, who), JSON.stringify(seen));
  } catch {
    /* storage blocked: the next open asks again */
  }
}

/** A wrap that failed to open (signer said no, timed out) is asked again
 *  after this long, not on every open. */
const SEEN_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a relay wrap needs the signer to open it. Not when this device
 * already holds that version (it pushed it, or opened it before), when it
 * was deleted here (unless a newer copy arrived after the blank was queued),
 * or when local edits will replace it anyway.
 */
export function needsDecrypt(
  ev: { d: string; at: number },
  all: DraftMap,
  blanks: BlankMap,
  seen: SeenMap,
  nowMs: number
): boolean {
  const queued = blanks[ev.d];
  if (queued && ev.at <= blankCutoff(queued)) return false;
  const local = all[ev.d];
  if (local && local.relay && local.relay.at >= ev.at) return false;
  const was = seen[ev.d];
  if (was && was.at >= ev.at && (!was.retryAt || nowMs < was.retryAt)) return false;
  return true;
}

// The phone apps name a draft with a UUID; no other app here does.
const PHONE_DRAFT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A phone draft this device opened before it could read the pictures (see
 * mediaOnlyInTags): kept here without them, or taken for a deleted one when it
 * had no words. Opened once more, since the next save here would drop them for good.
 */
export function readWithoutMedia(
  ev: { d: string; k: number; at: number },
  all: DraftMap,
  blanks: BlankMap,
  seen: SeenMap,
  nowMs: number
): boolean {
  if (ev.k !== NOTE_KIND || !PHONE_DRAFT.test(ev.d) || blanks[ev.d]) return false;
  const was = seen[ev.d];
  if (!was || was.media || was.at !== ev.at || (was.retryAt && nowMs < was.retryAt)) return false;
  const local = all[ev.d];
  return !local || local.relay?.at === ev.at;
}

/** A draft here that still has to be opened once more (`readWithoutMedia`).
 *  Sent before that, it would replace the only copy with its pictures. */
export const stillWithoutMedia = (d: ComposerDraft, seen: SeenMap): boolean =>
  !!d.relay && readWithoutMedia({ d: d.id, k: d.relay.k, at: d.relay.at }, { [d.id]: d }, {}, seen, Infinity);

/** True when a newer remote wrap for this draft failed to open (signer refused
 *  or timed out). Local edits must wait until it is opened instead of
 *  overwriting the unopened copy on relays. */
export function hasUnopenedRemote(
  d: Pick<ComposerDraft, 'id' | 'relay'>,
  seen: SeenMap
): boolean {
  const s = seen[d.id];
  return !!s && !!s.retryAt && s.at > (d.relay?.at ?? 0);
}

/** Goes up whenever drafts are stored: they live in localStorage, which tells its own tab nothing. */
export const composerDraftsStored = writable(0);

export function storeDrafts(all: DraftMap, blanks: BlankMap, who = scope): boolean {
  try {
    localStorage.setItem(scoped(COMPOSER_DRAFTS_KEY, who), JSON.stringify(all));
    localStorage.setItem(scoped(COMPOSER_BLANKS_KEY, who), JSON.stringify(blanks));
    composerDraftsStored.update((n) => n + 1);
    return true;
  } catch {
    /* storage blocked or full: the draft is still in the editor */
    return false;
  }
}

export interface UploadedMediaPatch {
  localId: string;
  media: DraftMedia;
}

/**
 * Patch finished upload URLs into an already-stored draft matched by `localId`
 * without touching its text, poll, timestamps, or other edits — and without
 * resurrecting a draft that was deleted while the upload was in flight.
 */
export function patchUploadedMediaInDraft(
  all: DraftMap,
  draftId: string | null,
  updates: UploadedMediaPatch[]
): { all: DraftMap; changed: boolean } {
  if (!draftId || !updates.length) return { all, changed: false };
  const stored = all[draftId];
  if (!stored || !Array.isArray(stored.media) || !stored.media.length) {
    return { all, changed: false };
  }
  const byLocalId = new Map<string, DraftMedia>();
  for (const u of updates) {
    if (u && u.localId && u.media?.url) byLocalId.set(u.localId, u.media);
  }
  if (!byLocalId.size) return { all, changed: false };

  let changed = false;
  const nextMedia = stored.media.map((m) => {
    if (!m || !m.localId) return m;
    const uploaded = byLocalId.get(m.localId);
    if (!uploaded || !uploaded.url) return m;
    changed = true;
    const patched: DraftMedia = {
      ...m,
      url: uploaded.url,
      isVideo: Boolean(uploaded.isVideo)
    };
    if (uploaded.mime) patched.mime = uploaded.mime;
    if (uploaded.x) patched.x = uploaded.x;
    else delete patched.x;
    if (uploaded.dim) patched.dim = uploaded.dim;
    if (uploaded.blurhash) patched.blurhash = uploaded.blurhash;
    else delete patched.blurhash;
    delete patched.localId;
    delete patched.name;
    delete patched.memed;
    delete patched.memeRev;
    delete patched.sourceUrl;
    return patched;
  });

  if (!changed) return { all, changed: false };
  return {
    all: {
      ...all,
      [draftId]: {
        ...stored,
        media: nextMedia
      }
    },
    changed: true
  };
}

/** Persist finished upload URLs onto a stored draft for `who` after the
 *  composer has closed, leaving the stored draft's text untouched and doing
 *  nothing if the draft was already deleted. */
export function patchUploadedMediaInStoredDraft(
  draftId: string | null,
  updates: UploadedMediaPatch[],
  who = scope
): boolean {
  const patched = patchUploadedMediaInDraft(loadDrafts(who), draftId, updates);
  if (!patched.changed) return false;
  return storeDrafts(patched.all, loadBlanks(who), who);
}

/**
 * Adopt any non-empty drafts written while signed out (`anon` scope) into
 * `pubkey`'s draft store and clear the `anon` keys so the text carries over
 * on sign-in and is not left behind for the next signed-out visitor.
 */
export function adoptAnonDrafts(
  pubkey: string,
  allocId: () => string = () => newDraftId(Date.now())
): number {
  if (!pubkey) return 0;
  const anon = loadDrafts('');
  const entries = Object.values(anon).filter((d) => d && draftHasContent(d));
  if (!entries.length) return 0;

  const ownerDrafts = { ...loadDrafts(pubkey) };
  const ownerBlanks = { ...loadBlanks(pubkey) };
  let adopted = 0;

  for (const d of entries) {
    let targetId = d.id;
    while (!targetId || ownerDrafts[targetId] || ownerBlanks[targetId]) {
      targetId = allocId();
    }
    ownerDrafts[targetId] = { ...d, id: targetId, relay: undefined };
    adopted++;
  }

  if (!storeDrafts(ownerDrafts, ownerBlanks, pubkey)) return 0;

  try {
    localStorage.removeItem(scoped(COMPOSER_DRAFTS_KEY, ''));
    localStorage.removeItem(scoped(COMPOSER_BLANKS_KEY, ''));
  } catch {
    /* storage blocked */
  }
  return adopted;
}

/** How many saved drafts an account has, read without loading the composer. */
export function composerDraftCount(pubkey: string): number {
  return Object.values(loadDrafts(pubkey)).filter((d) => d && draftHasContent(d)).length;
}

/** Every saved draft across all account scopes in this browser (used to sweep
 *  orphaned staged-media blobs without deleting another account's staged pictures).
 *  Returns `null` if storage cannot be read or any draft scope is unreadable so
 *  staged-media cleanup skips sweeping instead of deleting referenced pictures. */
export function loadAllScopedDrafts(): DraftMap | null {
  const merged: DraftMap = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key !== COMPOSER_DRAFTS_KEY && !key.startsWith(`${COMPOSER_DRAFTS_KEY}:`)) continue;
      const text = localStorage.getItem(key);
      if (!text) continue;
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      for (const [id, d] of Object.entries(raw as DraftMap)) {
        if (d && typeof d === 'object') merged[`${key}:${id}`] = d;
      }
    }
  } catch {
    return null;
  }
  return merged;
}

// ── sync ───────────────────────────────────────────────────────────

export interface PublishResult {
  /** True when the adapter simulated a dry-run without sending to any relay. */
  dryRun?: boolean;
}

export interface SyncIO {
  core: CoreHelpers;
  NT: unknown;
  selfPubkey(): string;
  /** NIP-44 to self (for the captured owner). */
  encrypt(plaintext: string, owner?: string): Promise<string>;
  /** `again` when someone asked for this sync: what the signer turned down before is asked
   *  again. `alongside` otherwise. Either way one "no" answers for the rest of the sync. */
  decrypt(
    ciphertext: string,
    owner?: string,
    ask?: { again?: AskAgain; alongside?: AskAgain }
  ): Promise<string>;
  /** The relays drafts are sent to (the private list for the captured owner). */
  writeRelays(owner?: string): Promise<string[]>;
  /** The relays drafts are read from (private list and write relays for the captured owner). */
  readRelays(owner?: string): Promise<string[]>;
  /** Sign and publish; resolves when at least one relay took it, or `{ dryRun: true }` when simulated. */
  publish(
    relays: string[],
    event: { kind: number; created_at: number; tags: string[][]; content: string },
    opts?: { expectedPubkey?: string }
  ): Promise<PublishResult | void>;
  query(relays: string[], filter: Record<string, unknown>): Promise<WrapEvent[]>;
  now(): number;
  /** Called right after a pull merges remote drafts into storage (before push starts). */
  onPullMerged?(info: { forked: Record<string, string> }): void;
}

export interface SyncReport {
  pushed: number;
  blanked: number;
  pulled: number;
  /** Local copies dropped because another app deleted the draft. */
  removed: number;
  failed: number;
  /** Wraps the signer was asked to open. */
  decrypted: number;
  /** Drafts on relays the signer didn't open, now or in the last day. */
  unopened?: number;
  /** Drafts forked to a new local id because a newer remote copy arrived while local had unsynced edits. */
  forked?: Record<string, string>;
}

/** What relays said right before something is sent. */
interface Asked {
  /** The write relays that answered. */
  heard: string[];
  /** Whether one holds a later version than the one known here. */
  isNewer(id: string, known?: number): boolean;
  /** Whether the version of that time may be the latest on relays, and one that can
   *  be read: not expired. Yes too when it wasn't found, but not all relays answered. */
  mayHold(id: string, at: number): boolean;
  /** The time to send it with: when they were asked, so what another device saves
   *  while the signer is waited for stays the later one. After any version known. */
  timeFor(id: string, known?: number): number;
}

/**
 * One sync: when pulling, read the relays and merge first (keeping both copies
 * if a newer remote draft conflicts with an unsynced local edit, and dropping
 * any queued blank superseded by a newer relay draft), then push what changed,
 * then blank what is still queued. Callers share an in-flight sync. Reads and
 * writes the store itself, so a sync that outlives the composer (one started
 * as it closed) still lands.
 */
export function createDraftSync(io: SyncIO) {
  let running: Promise<SyncReport> | null = null;

  async function pushOne(d: ComposerDraft, owner: string, to: Asked): Promise<RelayPointer | null> {
    const nowSecs = to.timeFor(d.id, d.relay?.at);
    const inner = buildInner(d, { core: io.core, selfPubkey: owner, NT: io.NT, nowSecs });
    if (!inner) throw new Error('nothing to save');
    const plaintext = JSON.stringify(inner);
    if (new TextEncoder().encode(plaintext).length > NIP44_MAX_PLAINTEXT) throw new Error('too long for a relay draft');
    const k = Number(inner.kind);
    const content = await io.encrypt(plaintext, owner);
    if (io.selfPubkey() !== owner) return null;
    const res = await io.publish(
      to.heard,
      {
        kind: DRAFT_WRAP_KIND,
        created_at: nowSecs,
        tags: wrapTags(d.id, k, nowSecs),
        content
      },
      { expectedPubkey: owner }
    );
    if (res && res.dryRun) return null;
    return { d: d.id, k, at: nowSecs, sum: contentSum(d), words: wordsSum(d) };
  }

  async function blankOne(d: string, prior: BlankEntry, owner: string, to: Asked): Promise<number | null> {
    const nowSecs = to.timeFor(d, blankCutoff(prior));
    // Blanked wherever drafts are read from: another client may hold it there.
    const relays = await io.readRelays(owner);
    if (io.selfPubkey() !== owner) return null;
    const res = await io.publish(
      relays,
      {
        kind: DRAFT_WRAP_KIND,
        created_at: nowSecs,
        tags: wrapTags(d, prior.k, nowSecs),
        content: ''
      },
      { expectedPubkey: owner }
    );
    if (res && res.dryRun) return null;
    return nowSecs;
  }

  /**
   * Every draft wrap of the account, asked of each relay on its own and
   * paged, as Sidecar reads them: no `#k` filter (not every relay indexes
   * it, and blanks of other kinds matter too), and not cut off at one page
   * when an account holds more wraps and blanks than a relay returns at
   * once. Throws only when no relay answered.
   */
  async function queryDraftWraps(relays: string[], me: string): Promise<WrapEvent[]> {
    const seenIds = new Set<string>();
    const events: WrapEvent[] = [];
    let answered = false;
    await Promise.all(
      relays.map(async (url) => {
        const relaySeen = new Set<string>();
        let until: number | null = null;
        for (let page = 0; page < WRAP_MAX_PAGES; page++) {
          const filter: Record<string, unknown> = { kinds: [DRAFT_WRAP_KIND], authors: [me], limit: WRAP_PAGE };
          if (until !== null) filter.until = until;
          let got: WrapEvent[];
          try {
            got = (await io.query([url], filter)) || [];
          } catch {
            break;
          }
          answered = true;
          let relayFresh = 0;
          for (const ev of got) {
            if (!ev) continue;
            const key = ev.id || `${ev.tags?.find((t) => t[0] === 'd')?.[1]}:${ev.created_at}`;
            if (!relaySeen.has(key)) {
              relaySeen.add(key);
              relayFresh++;
            }
            if (seenIds.has(key)) continue;
            seenIds.add(key);
            events.push(ev);
          }
          // Short (a relay's own cap can sit under the page size), or nothing
          // new from this relay (one second holding more than a page): done with this relay.
          if (got.length < WRAP_PAGE_FULL || !relayFresh) break;
          until = Math.min(...got.map((ev) => ev.created_at));
        }
      })
    );
    if (!answered && relays.length) throw new Error('no draft relay answered');
    return events;
  }

  /** NIP-09 deletions of the drafts this device holds a relay copy of, and of `also`.
   *  Best effort: a relay that does not answer leaves the drafts as they are. */
  async function queryNip09Deletions(relays: string[], me: string, known: DraftMap, also: string[]): Promise<GoneDraft[]> {
    const held = Object.values(known)
      .filter((d) => d && d.relay)
      .map((d) => d.id);
    const coords = [...new Set([...held, ...also])].map((d) => `${DRAFT_WRAP_KIND}:${me}:${d}`);
    if (!coords.length || !relays.length) return [];
    const out: GoneDraft[] = [];
    for (let i = 0; i < coords.length; i += NIP09_CHUNK) {
      try {
        const events = await io.query(relays, { kinds: [5], authors: [me], '#a': coords.slice(i, i + NIP09_CHUNK) });
        out.push(...nip09Deletions(events || [], me));
      } catch {
        /* unanswered: nothing is removed on its account */
      }
    }
    return out;
  }

  const keep = (all: DraftMap, blanks: BlankMap, who: string) =>
    storeDrafts(all, pruneExpiredBlanks(blanks, Math.floor(io.now() / 1000)), who);

  /** Send one draft, and note which version relays have. False once the account has changed. */
  async function pushAndRecord(d: ComposerDraft, who: string, report: SyncReport, to: Asked): Promise<boolean> {
    try {
      const ptr = await pushOne(d, who, to);
      if (io.selfPubkey() !== who) return false;
      if (!ptr) return true; // dry-run: keep unsent state intact
      const all = loadDrafts(who);
      const blanks = loadBlanks(who);
      // Record the version that was actually sent (`ptr.sum` is the sent
      // snapshot's checksum), even if the user edited the draft while it was
      // going up. `needsPush` checks `relay.sum !== contentSum(draft)`, so
      // the newer edit still pushes next time, while the next pull recognizes
      // our own wrap at `ptr.at` instead of forking a false second copy.
      if (all[d.id]) {
        if (!all[d.id].relay || all[d.id].relay!.at < ptr.at) {
          const restored = all[d.id].relay?.restored;
          all[d.id] = { ...all[d.id], relay: restored ? { ...ptr, restored } : ptr };
          keep(all, blanks, who);
        }
      } else {
        // Deleted locally while its first publish was in flight: queue a
        // blank covering the newly published version so the next pull cannot
        // resurrect it.
        const existing = blanks[d.id];
        const nextAt = Math.max(ptr.at, existing ? blankCutoff(existing) : 0);
        blanks[d.id] = {
          k: ptr.k,
          at: nextAt,
          queuedAt: Math.max(Math.floor(io.now() / 1000), nextAt)
        };
        keep(all, blanks, who);
      }
      report.pushed++;
    } catch {
      report.failed++;
    }
    return true;
  }

  // Deletions the signer turned down: not asked for again until someone asks for a sync.
  const declinedBlanks = new Set<string>();

  async function run(pull: boolean, again?: AskAgain): Promise<SyncReport> {
    const retry = !!again;
    const ask = again ? { again } : { alongside: askAgain() };
    const report: SyncReport = { pushed: 0, blanked: 0, pulled: 0, removed: 0, failed: 0, decrypted: 0 };
    // The store and the signer must be the same account, for the whole run.
    const who = io.selfPubkey();
    if (!who || who !== scope) return report;
    const sameAccount = () => io.selfPubkey() === who;
    const loadDrafts_ = () => loadDrafts(who);
    const loadBlanks_ = () => loadBlanks(who);
    const store_ = (all: DraftMap, blanks: BlankMap) => keep(all, blanks, who);

    /** The latest version of each draft that this run has read. */
    const readAt = new Map<string, number>();
    if (pull) {
      if (!sameAccount()) return report;
      try {
        const me = who;
        const relays = await io.readRelays(me);
        if (!sameAccount()) return report;
        const events = await queryDraftWraps(relays, me);
        if (!sameAccount()) return report;
        const items: PulledDraft[] = [];
        const supersededBlanks = new Set<string>();
        const seen = loadSeen(who);
        const known = loadDrafts_();
        const knownBlanks = loadBlanks_();
        const live = liveWraps(events, me, Math.floor(io.now() / 1000)).map((ev) => ({
          ev,
          d: ev.tags.find((t) => t[0] === 'd')![1],
          k: Number(ev.tags.find((t) => t[0] === 'k')![1])
        }));
        const withoutMedia = (w: (typeof live)[number], nowMs: number) =>
          readWithoutMedia({ d: w.d, k: w.k, at: w.ev.created_at }, known, knownBlanks, seen, nowMs);
        // Not here, so a repair would bring them back: were they deleted?
        const comingBack = live.filter((w) => !known[w.d] && withoutMedia(w, Infinity)).map((w) => w.d);
        const gone: GoneDraft[] = [
          ...blankedWraps(events, me),
          ...(await queryNip09Deletions(relays, me, known, comingBack))
        ];
        let unopened = 0;
        for (const wrap of live) {
          const { ev, d, k } = wrap;
          if (!sameAccount()) return report;
          // A live wrap saved after a blank was queued belongs to another
          // app's newer draft: strike the blank even if decryption is refused.
          const queued = knownBlanks[d];
          if (queued && ev.created_at > blankCutoff(queued)) supersededBlanks.add(d);
          // Every decrypt is a signer request: a version this device has
          // already opened, or holds itself, is not asked for again.
          const nowMs = retry ? Infinity : io.now();
          const again = withoutMedia(wrap, nowMs);
          if (again && gone.some((g) => g.d === d && g.at >= ev.created_at)) {
            // Deleted, though a relay still has it: nothing to ask the signer.
            seen[d] = { at: ev.created_at, media: true };
            continue;
          }
          if (!again && !needsDecrypt({ d, at: ev.created_at }, known, knownBlanks, seen, nowMs)) {
            if (withoutMedia(wrap, Infinity) || needsDecrypt({ d, at: ev.created_at }, known, knownBlanks, seen, Infinity)) {
              unopened++;
            }
            continue;
          }
          report.decrypted++;
          try {
            const plain = await io.decrypt(ev.content, me, ask);
            if (!sameAccount()) return report;
            seen[d] = { at: ev.created_at, media: true };
            // Another client's way of deleting: nothing inside, or (iOS) an
            // inner note with nothing in it.
            if (!plain.trim()) {
              gone.push({ d, at: ev.created_at });
              continue;
            }
            const inner = JSON.parse(plain);
            const fields = parseInner(inner, k, { core: io.core, selfPubkey: me });
            const leftBehind = (fields?.media ?? []).flatMap((m) => (m.url && !inner.content.includes(m.url) ? [m.url] : []));
            if (fields && draftHasContent(fields)) {
              items.push({ d, k, at: ev.created_at, fields, ...(again ? { again: leftBehind } : {}) });
            }
            else if (fields) gone.push({ d, at: ev.created_at });
          } catch {
            // Unopenable (refused, timed out, not ours to read): left alone,
            // never overwritten, and asked about again tomorrow, not next open.
            seen[d] = { at: ev.created_at, retryAt: io.now() + SEEN_RETRY_MS };
            unopened++;
          }
        }
        if (!sameAccount()) return report;
        // One that wasn't opened, deleted since, holds nothing back anymore.
        // Kept as read, since a relay may go on serving it after a kind 5.
        for (const g of gone) if (seen[g.d]?.retryAt && g.at >= seen[g.d].at) seen[g.d] = { at: seen[g.d].at, media: true };
        // Repaired in another tab while the signer was asked: a picture missing now was removed there.
        const elsewhere = loadSeen(who);
        for (const it of items) if (it.again && elsewhere[it.d]?.media && elsewhere[it.d].at === it.at) it.again = [];
        storeSeen(seen, who);
        if (unopened) report.unopened = unopened;
        const blanks = loadBlanks_();
        const before = loadDrafts_();
        const merged = mergeRemote(before, blanks, items, gone);
        for (const d of supersededBlanks) {
          const cur = merged.blanks[d];
          if (cur && knownBlanks[d] && blankCutoff(cur) <= blankCutoff(knownBlanks[d])) {
            delete merged.blanks[d];
          }
        }
        const forkIds = new Set(Object.values(merged.forked));
        if (forkIds.size) report.forked = merged.forked;
        report.pulled = Object.keys(merged.all).filter(
          (id) => !forkIds.has(id) && merged.all[id] !== before[id]
        ).length;
        report.removed = Object.keys(before).filter((id) => !merged.all[id]).length;
        store_(merged.all, merged.blanks);
        for (const ev of events) {
          const id = ev.tags.find((t) => t[0] === 'd')?.[1];
          if (id && ev.created_at > (readAt.get(id) ?? 0)) readAt.set(id, ev.created_at);
        }
        io.onPullMerged?.({ forked: merged.forked });
      } catch {
        report.failed++;
      }
    }

    const seenForPush = loadSeen(who);
    const changed = listDrafts(loadDrafts_()).filter(needsPush);
    const declinedKey = (d: string) => `${who}:${d}`;
    if (retry) declinedBlanks.clear();
    const toBlank = Object.entries(loadBlanks_())
      .filter(([d, b]) => b && !b.sentAt && !declinedBlanks.has(declinedKey(d)))
      .map(([d]) => d);
    if (!changed.length && !toBlank.length) return report;
    const asked = await askRelays([...changed.map((d) => d.id), ...toBlank], who, readAt);
    if (changed.length && !asked.heard.length) report.failed++;
    for (const d of asked.heard.length ? changed : []) {
      if (!sameAccount()) return report;
      if (asked.isNewer(d.id, d.relay?.at) || hasUnopenedRemote(d, seenForPush)) continue;
      if (stillWithoutMedia(d, seenForPush) && asked.mayHold(d.id, d.relay!.at)) continue;
      if (!(await pushAndRecord(d, who, report, asked))) return report;
    }

    const seenForBlank = loadSeen(who);
    for (const [d, prior] of Object.entries(loadBlanks_())) {
      if (!prior || prior.sentAt) continue; // already acknowledged; retained only as a cutoff
      if (declinedBlanks.has(declinedKey(d))) continue;
      if (seenForBlank[d]?.retryAt && seenForBlank[d].at > blankCutoff(prior)) continue;
      // Written in on another device since it was deleted here: the next read brings it back.
      if (asked.isNewer(d, blankCutoff(prior))) continue;
      if (!sameAccount()) return report;
      try {
        const sentAt = await blankOne(d, prior, who, asked);
        if (!sameAccount()) return report;
        if (sentAt === null) continue; // dry-run: leave blank pending
        const blanks = loadBlanks_();
        const cur = blanks[d];
        if (cur && !cur.sentAt && blankCutoff(cur) <= sentAt) {
          blanks[d] = { ...cur, at: Math.max(cur.at, sentAt), sentAt };
          store_(loadDrafts_(), blanks);
        }
        report.blanked++;
      } catch (e) {
        report.failed++;
        if (!isUnapproved(e)) continue;
        // One "no" answers for all of them.
        for (const [id, blank] of Object.entries(loadBlanks_())) {
          if (!blank.sentAt) declinedBlanks.add(declinedKey(id));
        }
        break;
      }
    }

    return report;
  }

  /**
   * Asked right before sending. Another device's later version, one not in `readAt`
   * (versions merged by this run), is never written over unread: it may be Pantry only
   * by now. So drafts go only to `heard`, the relays that said what they hold.
   */
  async function askRelays(ids: string[], who: string, readAt = new Map<string, number>()): Promise<Asked> {
    const askedAt = Math.floor(io.now() / 1000);
    const filter = { kinds: [DRAFT_WRAP_KIND], authors: [who], '#d': ids };
    const writes = await io.writeRelays(who).catch(() => [] as string[]);
    const reads = await io.readRelays(who).catch(() => [] as string[]);
    const answered = new Set<string>();
    const latest = new Map<string, number>();
    const expired = new Set<string>();
    const urls = [...new Set([...writes, ...reads])];
    await Promise.all(
      urls.map(async (url) => {
        const events = await io.query([url], filter).catch(() => null);
        if (!events) return;
        answered.add(url);
        for (const ev of events) {
          const id = ev.tags.find((t) => t[0] === 'd')?.[1] ?? '';
          if (ev.pubkey !== who) continue;
          if (ev.created_at > (latest.get(id) ?? 0)) latest.set(id, ev.created_at);
          const until = Number(ev.tags.find((t) => t[0] === 'expiration')?.[1]);
          if (until && until <= askedAt) expired.add(`${id}:${ev.created_at}`);
        }
      })
    );
    return {
      heard: writes.filter((url) => answered.has(url)),
      isNewer: (id, known = 0) => (latest.get(id) ?? 0) > Math.max(known, readAt.get(id) ?? 0),
      mayHold: (id, at) => {
        const found = latest.get(id) ?? 0;
        return found === at ? !expired.has(`${id}:${at}`) : found < at && answered.size < urls.length;
      },
      timeFor: (id, known = 0) => Math.max(askedAt, known + 1, (readAt.get(id) ?? 0) + 1)
    };
  }

  /** `pushed` counts only this draft, unless a whole sync was needed: `whole`. */
  async function runOne(id: string): Promise<SyncReport & { whole?: boolean }> {
    const report: SyncReport = { pushed: 0, blanked: 0, pulled: 0, removed: 0, failed: 0, decrypted: 0 };
    const who = io.selfPubkey();
    if (!who || who !== scope) return report;
    const waiting = () => {
      const d = loadDrafts(who)[id];
      return d && needsPush(d) ? d : null;
    };
    const d = waiting();
    if (!d) return report;
    const asked = await askRelays([id], who);
    // Another device changed it, or its pictures were left behind: that is merged
    // first, as any sync does.
    const unread = stillWithoutMedia(d, loadSeen(who)) && asked.mayHold(id, d.relay!.at);
    if (unread || asked.isNewer(id, d.relay?.at)) return { ...(await run(true, askAgain())), whole: true };
    if (io.selfPubkey() !== who) return report;
    const now = waiting();
    if (now && !asked.heard.length) report.failed++;
    else if (now) await pushAndRecord(now, who, report, asked);
    return report;
  }

  let queued: Promise<SyncReport> | null = null;
  let queuedPull = false;
  let queuedAgain: AskAgain | undefined;
  const start = (pull: boolean, again?: AskAgain) => {
    const p: Promise<SyncReport> = run(pull, again).finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };
  return {
    /**
     * Send this one draft, and no other unless relays have a later version of it.
     * `saved` says whether they have it.
     */
    async save(id: string): Promise<SyncReport & { saved: boolean }> {
      const who = scope;
      while (queued || running) await (queued ?? running)!.catch(() => {});
      const p: ReturnType<typeof runOne> = runOne(id).finally(() => {
        if (running === p) running = null;
      });
      running = p;
      const report = await p;
      const d = loadDrafts(who)[report.forked?.[id] ?? id];
      // Written in while it went out, it is changed again already.
      const sent = report.pushed > 0 && !report.whole;
      return { ...report, saved: sent || noteRelayState(d) === 'synced' };
    },
    /**
     * `pull: false` sends what changed and opens nothing (no signer request): closing the
     * composer, where the next open reads the relays anyway. A draft that
     * another device changed meanwhile waits for that read.
     *
     * `retry` asks the signer again for drafts it didn't open in the last day:
     * for a sync someone asked for.
     *
     * A sync asked for while one is running may come after that run's
     * send step (closing the composer during the sync its opening began),
     * so it is never folded into it: one more run follows, covering every
     * request made in the meantime.
     */
    sync(opts: { pull?: boolean; retry?: boolean } = {}): Promise<SyncReport> {
      const pull = opts.pull !== false;
      const again = opts.retry === true ? askAgain() : undefined;
      if (!running) return start(pull, again);
      queuedPull = queuedPull || pull;
      queuedAgain = again ?? queuedAgain;
      if (!queued) {
        queued = running.then(() => {
          const [p, a] = [queuedPull, queuedAgain];
          queued = null;
          queuedPull = false;
          queuedAgain = undefined;
          return start(p, a);
        });
      }
      return queued;
    }
  };
}
