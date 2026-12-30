import { writable } from 'svelte/store';
import type { MediaAttachment } from '$lib/composerMedia';
import type { PollConfig } from '$lib/polls';
import type { PollDraft, SendChoices } from '$lib/composerDrafts';

/**
 * Reply drafts — auto-saved when a reply composer closes with unsent
 * content, so a tap-out or Esc never costs the member their words.
 *
 * Deliberately SEPARATE from the note draft (`zapcooking_note_draft` in
 * PostModal): replies and non-replies never collide, and clearing one
 * never touches the other.
 *
 * Keyed by the id of the note being replied to — reopening the reply box
 * for that note (from any surface) restores its draft, and the dock pill
 * routes to that note's thread. Records are account-scoped (pubkey guard)
 * and LRU-capped so a long session of abandoned replies can't grow the
 * store unbounded.
 */

const STORAGE_KEY = 'zapcooking_reply_drafts';
const MAX_DRAFTS = 20;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface ReplyDraftRecord {
  /** The note being replied to — the storage key and the dock's route. */
  targetId: string;
  /** Draft author; drafts from another account are never restored. */
  pubkey: string;
  /** Raw composer text (mentions as typed, not yet substituted). */
  text: string;
  media: MediaAttachment[];
  poll: PollConfig | null;
  /** The same poll as the composer holds it, with what `poll` has no place for. */
  pollDraft?: PollDraft | null;
  /** The tab it was being written on. Drafts from before this open on their poll. */
  tab?: 'notes' | 'polls';
  send?: SendChoices;
  /** Short display snippet for the dock pill. */
  preview: string;
  savedAt: number;
}

function hasLocalStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function isValidRecord(raw: unknown): raw is ReplyDraftRecord {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Partial<ReplyDraftRecord>;
  return (
    typeof r.targetId === 'string' &&
    typeof r.pubkey === 'string' &&
    typeof r.text === 'string' &&
    Array.isArray(r.media) &&
    typeof r.savedAt === 'number'
  );
}

/** Read, prune (age + cap), and return the records map. */
function loadRecords(): Map<string, ReplyDraftRecord> {
  const map = new Map<string, ReplyDraftRecord>();
  if (!hasLocalStorage()) return map;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return map;
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    const now = Date.now();
    const fresh: ReplyDraftRecord[] = [];
    for (const raw of Object.values(parsed)) {
      if (isValidRecord(raw) && now - raw.savedAt < MAX_AGE_MS) fresh.push(raw);
    }
    // Newest first; keep the cap.
    fresh.sort((a, b) => b.savedAt - a.savedAt);
    for (const rec of fresh.slice(0, MAX_DRAFTS)) map.set(rec.targetId, rec);
  } catch (error) {
    console.warn('[ReplyDrafts] Failed to load drafts:', error);
  }
  return map;
}

function write(map: Map<string, ReplyDraftRecord>): boolean {
  if (!hasLocalStorage()) return false;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
    return true;
  } catch (error) {
    console.warn('[ReplyDrafts] Failed to save drafts:', error);
    return false;
  }
}

/** False when the change could not be written: the storage is full, or blocked. */
function persist(): boolean {
  if (write(records)) {
    stored = new Map(records);
    notStored.clear();
    // A draft there is no room for must not hold up the rest: one that was sent would come back.
  } else if (!notStored.size || !write(stored)) {
    return false;
  }
  replyDraftsStore.set([...records.values()].sort((a, b) => b.savedAt - a.savedAt));
  return true;
}

/** Live list of the member's reply drafts, newest first. */
export const replyDraftsStore = writable<ReplyDraftRecord[]>([]);

/**
 * Set by the reply dock when the member taps a draft pill: the target
 * note's thread page consumes it to auto-open the reply box for that
 * note, then clears it.
 */
export const replyDraftResumeTarget = writable<string | null>(null);

/** Saves the storage had no room for. They are only on this page. */
const notStored = new Map<string, ReplyDraftRecord>();
/** What the storage holds. */
let stored = loadRecords();
/** That, and what it had no room for. */
let records = new Map(stored);
// Persist the pruned result so aged-out records don't linger in storage.
persist();

/**
 * The drafts as they are now. Another tab may have saved or deleted some since this page
 * loaded, and every save writes the whole list, so it's read again before each use. What was
 * known before stays when the storage can't be read.
 */
function current(): Map<string, ReplyDraftRecord> {
  if (!hasLocalStorage()) return records;
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
    stored = new Map(
      Object.values(parsed)
        .filter(isValidRecord)
        .map((rec) => [rec.targetId, rec])
    );
    records = new Map(stored);
    for (const rec of notStored.values()) {
      if (rec.savedAt >= (stored.get(rec.targetId)?.savedAt ?? 0)) records.set(rec.targetId, rec);
    }
  } catch (error) {
    console.warn('[ReplyDrafts] Failed to read drafts:', error);
  }
  return records;
}

/** False when it could not be stored. It stays on this page then. */
function keep(rec: ReplyDraftRecord): boolean {
  records.set(rec.targetId, rec);
  stored.set(rec.targetId, rec);
  const written = persist();
  if (written) notStored.delete(rec.targetId);
  else notStored.set(rec.targetId, rec);
  return written;
}

function drop(targetId: string): void {
  records.delete(targetId);
  stored.delete(targetId);
  notStored.delete(targetId);
}

function draftPreview(text: string, media: MediaAttachment[], poll: PollConfig | null): string {
  const t = text.trim();
  if (t) return t.length > 60 ? `${t.slice(0, 60).trimEnd()}…` : t;
  if (media.length > 0) return media.length === 1 ? '1 attachment' : `${media.length} attachments`;
  if (poll) return `Poll (${poll.options.length} options)`;
  return '';
}

export function hasReplyDraftContent(
  text: string,
  media: MediaAttachment[],
  poll: PollConfig | null
): boolean {
  return Boolean(text.trim() || media.length > 0 || poll);
}

/** Upsert a draft for `targetId`. An empty draft deletes the record. False when it could not be kept. */
export function saveReplyDraft(
  targetId: string,
  pubkey: string,
  draft: {
    text: string;
    media: MediaAttachment[];
    poll: PollConfig | null;
    pollDraft?: PollDraft | null;
    tab?: 'notes' | 'polls';
    send?: SendChoices;
  }
): boolean {
  if (!targetId || !pubkey) return false;
  if (!hasReplyDraftContent(draft.text, draft.media, draft.poll)) {
    deleteReplyDraft(targetId);
    return true;
  }
  const rec: ReplyDraftRecord = {
    targetId,
    pubkey,
    text: draft.text,
    media: draft.media,
    poll: draft.poll,
    ...(draft.poll && draft.pollDraft ? { pollDraft: draft.pollDraft } : {}),
    ...(draft.tab ? { tab: draft.tab } : {}),
    ...(draft.send ? { send: draft.send } : {}),
    preview: draftPreview(draft.text, draft.media, draft.poll),
    // Strictly increasing per target, so two saves inside one millisecond
    // still read as different revisions (see replyDraftRevision).
    savedAt: Math.max(Date.now(), (current().get(targetId)?.savedAt ?? 0) + 1)
  };
  return keep(rec);
}

/** The draft for `targetId` when it belongs to `pubkey`, else null. */
export function getReplyDraft(targetId: string, pubkey: string | null | undefined): ReplyDraftRecord | null {
  const rec = current().get(targetId);
  if (!rec || !pubkey || rec.pubkey !== pubkey) return null;
  return rec;
}

/** The draft for `targetId`, whichever account or tab wrote it. */
export function anyReplyDraft(targetId: string): ReplyDraftRecord | null {
  return current().get(targetId) ?? null;
}

/**
 * Which save of `targetId`'s draft is on disk — null when there is none.
 * Whatever account wrote it: a background job holding an older copy uses
 * this to tell whether anyone has saved over it since, and must leave a
 * newer record alone either way.
 */
export function replyDraftRevision(targetId: string): number | null {
  return current().get(targetId)?.savedAt ?? null;
}

export function deleteReplyDraft(targetId: string): void {
  if (!current().has(targetId)) return;
  drop(targetId);
  persist();
}

/**
 * Drop drafts whose words are already on the wire. A proof-of-work reply
 * publishes from a background job; if the page unloads between the relay
 * accepting the event and the job's own draft cleanup, the record survives
 * reload and the pill offers to "continue" words that were already sent.
 *
 * `match` reports whether a stored draft is the one that published: same
 * account, and the stored text equal to the published content (mention-
 * substituted wire form, so the raw draft is compared against what the
 * composer handed the miner). Only exact matches are removed — a draft the
 * member has edited since stays.
 *
 * Returns the ids of the drafts that were dropped.
 */
export function prunePublishedReplyDrafts(
  match: (draft: ReplyDraftRecord) => boolean
): string[] {
  const dropped: string[] = [];
  for (const [id, rec] of current()) {
    if (match(rec)) {
      drop(id);
      dropped.push(id);
    }
  }
  if (dropped.length > 0) persist();
  return dropped;
}

export function clearReplyDrafts(): void {
  notStored.clear();
  stored = new Map();
  records = new Map();
  persist();
}

/**
 * Target ids whose reply is currently being mined/published in the
 * background (see $lib/comments/minedReply).
 *
 * During the flight the draft record stays on disk only so a stopped or
 * failed mine can hand the words back — it is not an invitation for a
 * freshly mounted composer to restore them: the words are being posted
 * right now, not waiting to be typed again. Composers check this before
 * restoring on mount; the flag clears when the flight ends either way
 * (success deletes the draft, a stop or failure hands the words back).
 */
const replyPublishing = writable<ReadonlySet<string>>(new Set());

export const replyPublishingStore = { subscribe: replyPublishing.subscribe };

export function beginReplyPublish(targetId: string): void {
  if (!targetId) return;
  replyPublishing.update((set) => {
    const next = new Set(set);
    next.add(targetId);
    return next;
  });
}

export function endReplyPublish(targetId: string): void {
  if (!targetId) return;
  replyPublishing.update((set) => {
    if (!set.has(targetId)) return set;
    const next = new Set(set);
    next.delete(targetId);
    return next;
  });
}

/**
 * Patch finished upload URLs onto an existing stored reply draft matched by
 * `localId`, leaving its text, poll, and alt edits untouched and never
 * resurrecting a reply draft deleted while the upload was in flight.
 */
export function patchReplyDraftUploadedMedia(
  targetId: string,
  pubkey: string,
  updates: Array<{ localId: string; media: { url?: string; isVideo?: boolean } }>
): boolean {
  if (!targetId || !pubkey || !updates.length) return false;
  const rec = getReplyDraft(targetId, pubkey);
  if (!rec || !rec.media.length) return false;
  const byLocalId = new Map<string, { url: string; isVideo?: boolean }>();
  for (const u of updates) {
    if (u?.localId && u.media?.url) {
      byLocalId.set(u.localId, { url: u.media.url, isVideo: u.media.isVideo });
    }
  }
  if (!byLocalId.size) return false;

  let changed = false;
  const nextMedia = rec.media.map((m) => {
    const localId = (m as unknown as { localId?: string })?.localId;
    if (!localId) return m;
    const uploaded = byLocalId.get(localId);
    if (!uploaded) return m;
    changed = true;
    return {
      url: uploaded.url,
      ...(m.alt ? { alt: m.alt } : {}),
      ...(uploaded.isVideo ? { isVideo: true } : { isVideo: false })
    } as MediaAttachment;
  });

  if (!changed) return false;
  keep({ ...rec, media: nextMedia });
  return true;
}

/**
 * Combine account-scoped note/poll drafts with reply drafts for Sidecar's
 * staged-media orphan sweep. Returns `null` when `scopedDrafts` is `null`
 * (storage unreadable) so the sweep skips deletion instead of treating
 * unreadable drafts as empty.
 */
export function combineDraftsForMediaSweep<T extends Record<string, unknown>>(
  scopedDrafts: T | null,
  replyDrafts: ReplyDraftRecord[]
): Record<string, unknown> | null {
  if (!scopedDrafts) return null;
  return {
    ...scopedDrafts,
    ...Object.fromEntries(replyDrafts.map((r) => [`reply:${r.pubkey}:${r.targetId}`, r]))
  };
}
