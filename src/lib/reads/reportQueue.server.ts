/**
 * The report queue behind /admin/reads-moderation.
 *
 * Each report is a row of its own (moderation.server.ts). Reports of the same post by the
 * same author, or of the same person, are put together here, with a count. The author comes
 * from whoever reported, so a wrong one makes a separate item instead of joining the real one.
 *
 * Urgent reports are never put together with the rest: closing a spam report must not close
 * a child safety one. The count is of reports, not people: we don't keep who sent them.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  LOG_PREFIX,
  LOG_TTL_SECONDS,
  URGENT_PREFIX,
  devStore,
  summarizeReview,
  type ReadsModerationKV,
  type ReadsReviewLog,
  type ReadsReviewSummary
} from './moderation.server';
import type { KeywordHit, ReportedItem, ReportQueue } from './reportQueue';

const HANDLED_PREFIX = 'reads_mod:handled:';
const ID = /^(urgent|other):[0-9a-f]{64}$/;

/** A request can make 1,000 KV calls, so each part of the page has its share. */
const MAX_UNLABELLED = 400;
const MAX_NOTES = 300;
const MAX_HITS = 100;
const SHOWN_OPEN = 300;
const SHOWN_HANDLED = 100;
const NOTES_EACH = 3;

type Store = NonNullable<ReadsModerationKV>;
type Handled = { by: string; at: string; upTo: string };
interface Row {
  key: string;
  at: string;
  summary: ReadsReviewSummary;
  log?: ReadsReviewLog;
}
interface Item extends ReportedItem {
  withNotes: Row[];
}

async function keysOf(store: Store, prefix: string) {
  const keys: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list!({ prefix, limit: 1000, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete === false ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function readLog(store: Store, key: string): Promise<ReadsReviewLog | null> {
  const raw = (await store.get(key, 'text')) as string | null;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReadsReviewLog;
  } catch {
    return null;
  }
}

/** Every row, the newest first. Rows from before summaries, or too long for one, are read. */
async function readRows(store: Store): Promise<{ rows: Row[]; incomplete: boolean }> {
  const rows: Row[] = [];
  const unlabelled: { key: string; at: string }[] = [];
  for (const prefix of [URGENT_PREFIX, LOG_PREFIX]) {
    const keys = await keysOf(store, prefix);
    keys.sort((a, b) => (a.name < b.name ? 1 : -1));
    for (const { name: key, metadata } of keys) {
      const at = key.slice(prefix.length, prefix.length + 24);
      if (metadata) rows.push({ key, at, summary: metadata as ReadsReviewSummary });
      else unlabelled.push({ key, at });
    }
  }
  const read = await Promise.all(
    unlabelled.slice(0, MAX_UNLABELLED).map(async ({ key, at }): Promise<Row | null> => {
      const log = await readLog(store, key);
      return log && { key, at, summary: summarizeReview(log), log };
    })
  );
  rows.push(...read.filter((row): row is Row => row !== null));
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  return { rows, incomplete: unlabelled.length > MAX_UNLABELLED };
}

function idOf({ eventId, naddr, pubkey }: ReadsReviewSummary, urgent: boolean): string {
  const about = JSON.stringify([eventId || naddr, pubkey]);
  return `${urgent ? 'urgent' : 'other'}:${bytesToHex(sha256(utf8ToBytes(about)))}`;
}

async function readItems(store: Store) {
  const [{ rows, incomplete }, marks] = await Promise.all([
    readRows(store),
    keysOf(store, HANDLED_PREFIX)
  ]);
  const handled = new Map(
    marks.map(({ name, metadata }) => [name.slice(HANDLED_PREFIX.length), metadata as Handled])
  );

  const items = new Map<string, Item>();
  for (const row of rows) {
    const { kind, eventId, pubkey, naddr, note } = row.summary;
    if (kind !== 'report') continue;
    const urgent = row.key.startsWith(URGENT_PREFIX);
    const reason = row.summary.reason ?? 'other';
    const id = idOf(row.summary, urgent);
    let item = items.get(id);
    if (!item) {
      // The first row met is the newest one.
      const mark = handled.get(id);
      item = {
        id,
        urgent,
        eventId,
        pubkey,
        naddr,
        count: 0,
        reasons: {},
        first: row.at,
        last: row.at,
        notes: [],
        moreNotes: 0,
        open: !mark || row.at > mark.upTo,
        ...(mark && { handled: { by: mark.by, at: mark.at } }),
        withNotes: []
      };
      items.set(id, item);
    }
    item.count += 1;
    item.reasons[reason] = (item.reasons[reason] ?? 0) + 1;
    item.first = row.at;
    if (note) item.withNotes.push(row);
  }
  return { rows, items: [...items.values()], incomplete };
}

const rank = (item: Item) => (item.reasons.child_safety ? 0 : item.urgent ? 1 : 2);

/** Throws when the rows can't be read, so that isn't mistaken for an empty queue. */
export async function readReportQueue(kv: ReadsModerationKV): Promise<ReportQueue> {
  const store = kv ?? devStore;
  const { rows, items, incomplete } = await readItems(store);

  const open = items
    .filter((item) => item.open)
    .sort((a, b) => rank(a) - rank(b) || (a.last < b.last ? 1 : -1));
  const handled = items
    .filter((item) => !item.open)
    .sort((a, b) => (a.handled!.at < b.handled!.at ? 1 : -1));

  let left = MAX_NOTES;
  const withTheirNotes = (item: Item): Promise<ReportedItem> => {
    const { withNotes, ...shown } = item;
    const wanted = withNotes.slice(0, Math.min(NOTES_EACH, left));
    left -= wanted.length;
    return Promise.all(wanted.map((row) => row.log ?? readLog(store, row.key))).then((logs) => ({
      ...shown,
      notes: logs.flatMap((log) =>
        log?.details
          ? [{ at: log.createdAt, reason: log.reason ?? 'other', text: log.details }]
          : []
      ),
      moreNotes: withNotes.length - wanted.length
    }));
  };

  const hits = rows.filter((row) => row.summary.kind === 'keyword').slice(0, MAX_HITS);
  const [openShown, handledShown, hitLogs] = await Promise.all([
    Promise.all(open.slice(0, SHOWN_OPEN).map(withTheirNotes)),
    Promise.all(handled.slice(0, SHOWN_HANDLED).map(withTheirNotes)),
    Promise.all(hits.map((row) => row.log ?? readLog(store, row.key)))
  ]);
  return {
    open: openShown,
    handled: handledShown,
    openTotal: open.length,
    handledTotal: handled.length,
    hits: hitLogs.flatMap((log): KeywordHit[] =>
      log
        ? [
            {
              pubkey: log.pubkey,
              eventId: log.eventId,
              matchedTerm: log.matchedTerm,
              field: log.field,
              createdAt: log.createdAt
            }
          ]
        : []
    ),
    incomplete
  };
}

/** What the daily message says. */
export async function countOpenReports(kv: ReadsModerationKV) {
  const { items, incomplete } = await readItems(kv ?? devStore);
  const open = items.filter((item) => item.open);
  return {
    open: open.length,
    urgent: open.filter((item) => item.urgent).length,
    incomplete
  };
}

/**
 * Closes the reports up to `upTo`, the newest one the admin was shown. One that came in
 * after that keeps the item open.
 */
export async function handleReport(
  kv: ReadsModerationKV,
  { id, upTo, by }: { id: unknown; upTo: unknown; by: string }
): Promise<ReportedItem['handled'] | null> {
  const at = new Date().toISOString();
  if (typeof id !== 'string' || !ID.test(id)) return null;
  // The same form as the times it's compared with, and not in the future.
  if (typeof upTo !== 'string' || !Number.isFinite(Date.parse(upTo))) return null;
  if (new Date(upTo).toISOString() !== upTo || upTo > at) return null;
  const mark: Handled = { by, at, upTo };
  await (kv ?? devStore).put(HANDLED_PREFIX + id, '1', {
    metadata: mark,
    // Every report it closes will be gone by then. Urgent ones stay.
    ...(id.startsWith('urgent:') ? {} : { expirationTtl: LOG_TTL_SECONDS })
  });
  return { by, at };
}

export async function reopenReport(kv: ReadsModerationKV, id: unknown): Promise<boolean> {
  if (typeof id !== 'string' || !ID.test(id)) return false;
  await (kv ?? devStore).delete(HANDLED_PREFIX + id);
  return true;
}
