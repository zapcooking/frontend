/**
 * KV layout for /pow (namespace binding POW):
 *
 *   pow:prs:{repo}:{yyyy-mm}  PrRecord[] shard, month of mergedAt in UTC
 *                             (a storage detail — display buckets are
 *                             zoned in rollup.ts)
 *   pow:cursor:{repo}         RepoSyncState (cursor + resumable backfill)
 *   pow:summary               StoredSummary (the served body + its ETag)
 *   pow:head                  { latestId, updatedAt, etag } for cheap polling
 *   pow:lock                  best-effort refresh lock
 *
 * Upserts are idempotent by PR id: replaying any sync is harmless, which is
 * what makes the lock's weakness (below) acceptable.
 */

import { REPOS, START_MS, isCountOnlyRepo, type CountOnlyPowRepo, type PowRepo } from './config';
import type { RepoSyncState } from './github.server';
import type { CountOnlyPrRecord, PrRecord } from './types';

export interface PowKV {
  get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StoredSummary {
  /** Exactly the /api/pow response body. */
  body: string;
  etag: string;
  /** Zone-local day the summary was computed for (its streak is as of this). */
  asOfDate: string;
  /** Every repo fully synced as of the last refresh. */
  complete: boolean;
  /**
   * EXCLUDE_VERSION the stored records are being counted under. Absent on
   * summaries from before versioning (= 1).
   */
  excludeVersion?: number;
  /**
   * Index into REPOS the next refresh starts from. Rotated every refresh
   * so a deadline that fits only one repo can't starve the last ones.
   */
  nextRepoIndex?: number;
  /**
   * When the last full resync (cursors reset, every PR re-fetched) started.
   * A weekly one repairs any record lost to a KV write race. Absent on
   * older summaries until their next refresh stamps it.
   */
  lastFullSyncAt?: string;
  /**
   * Repos known to the code when this summary was built. Absent on older
   * summaries (which only covered PUBLIC_REPOS). When REPOS gains a repo,
   * an older summary is immediately due for refresh so the new repo
   * backfills from START without resetting existing cursors.
   */
  repos?: readonly PowRepo[];
  /**
   * Per-repo backoff for COUNT_ONLY_REPOS whose GitHub access is missing
   * (403 / GraphQL NOT_FOUND or FORBIDDEN). Keeps the public repos updating
   * normally while retrying the missing repo once per STALE_MS.
   */
  repoBackoffs?: Partial<Record<CountOnlyPowRepo, { label: string; until: string }>>;
  /** Last refresh GitHub answered, whether or not it changed anything. Drives staleness. */
  lastSuccessAt: string;
  /**
   * Set when GitHub refused a refresh (expired/revoked token, or a rate
   * limit). The body stays the last good summary; no refresh is tried
   * before `until`. Cleared by the next successful refresh.
   */
  backoff?: {
    reason: 'auth' | 'rate_limited';
    /** HTTP status or GraphQL error type. */
    label: string;
    until: string;
  };
}

export interface PowHead {
  latestId: string | null;
  updatedAt: string;
  etag: string;
}

const SUMMARY_KEY = 'pow:summary';
const HEAD_KEY = 'pow:head';
const LOCK_KEY = 'pow:lock';

const shardKey = (repo: PowRepo, month: string) => `pow:prs:${repo}:${month}`;
const cursorKey = (repo: PowRepo) => `pow:cursor:${repo}`;

async function getJson<T>(kv: PowKV, key: string): Promise<T | null> {
  return ((await kv.get(key, 'json')) as T | null) ?? null;
}

export async function readRepoState(kv: PowKV, repo: PowRepo): Promise<RepoSyncState> {
  return (await getJson<RepoSyncState>(kv, cursorKey(repo))) ?? { cursor: null, pending: null };
}

export async function writeRepoState(
  kv: PowKV,
  repo: PowRepo,
  state: RepoSyncState
): Promise<void> {
  await kv.put(cursorKey(repo), JSON.stringify(state));
}

/**
 * Defense in depth before persisting to KV: COUNT_ONLY_REPOS records keep
 * only aggregate fields, stripping any stray title/url/number/labels/etc.
 */
function sanitizeRecord(r: PrRecord): PrRecord {
  if (!isCountOnlyRepo(r.repo)) return r;
  const clean: CountOnlyPrRecord = {
    id: r.id,
    repo: r.repo,
    author: r.author,
    mergedAt: r.mergedAt,
    additions: r.additions,
    deletions: r.deletions,
    countedAdditions: r.countedAdditions,
    countedDeletions: r.countedDeletions
  };
  return clean;
}

/**
 * Merge records into their shards by id. Returns how many were new or
 * changed; shards with nothing new are not rewritten.
 */
export async function upsertRecords(kv: PowKV, records: readonly PrRecord[]): Promise<number> {
  const byShard = new Map<string, PrRecord[]>();
  for (const raw of records) {
    const r = sanitizeRecord(raw);
    const key = shardKey(r.repo, r.mergedAt.slice(0, 7));
    byShard.set(key, [...(byShard.get(key) ?? []), r]);
  }

  let changed = 0;
  for (const [key, incoming] of byShard) {
    const existing = (await getJson<PrRecord[]>(kv, key)) ?? [];
    const byId = new Map(existing.map((r) => [r.id, r]));
    let shardChanged = 0;
    for (const r of incoming) {
      const prev = byId.get(r.id);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(r)) {
        byId.set(r.id, r);
        shardChanged += 1;
      }
    }
    if (shardChanged > 0) {
      await kv.put(key, JSON.stringify([...byId.values()]));
      changed += shardChanged;
    }
  }
  return changed;
}

function utcMonths(from: Date, to: Date): string[] {
  const out: string[] = [];
  const d = new Date(`${from.toISOString().slice(0, 7)}-01T00:00:00Z`);
  const end = to.toISOString().slice(0, 7);
  while (d.toISOString().slice(0, 7) <= end) {
    out.push(d.toISOString().slice(0, 7));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}

/**
 * Every stored record. Shard keys are enumerated from START (not
 * kv.list(), whose results can lag writes by up to a minute).
 */
export async function readAllRecords(kv: PowKV, now: Date): Promise<PrRecord[]> {
  const keys = REPOS.flatMap((repo) => utcMonths(new Date(START_MS), now).map((m) => shardKey(repo, m)));
  const shards = await Promise.all(keys.map((k) => getJson<PrRecord[]>(kv, k)));
  return shards.flatMap((s) => s ?? []);
}

/** One stored record, or null. `mergedAt` picks the shard. */
export async function readRecord(
  kv: PowKV,
  repo: PowRepo,
  mergedAt: string,
  id: string
): Promise<PrRecord | null> {
  const shard = (await getJson<PrRecord[]>(kv, shardKey(repo, mergedAt.slice(0, 7)))) ?? [];
  return shard.find((r) => r.id === id) ?? null;
}

export function readHead(kv: PowKV): Promise<PowHead | null> {
  return getJson<PowHead>(kv, HEAD_KEY);
}

export function readSummary(kv: PowKV): Promise<StoredSummary | null> {
  return getJson<StoredSummary>(kv, SUMMARY_KEY);
}

export async function writeSummary(kv: PowKV, stored: StoredSummary): Promise<void> {
  await kv.put(SUMMARY_KEY, JSON.stringify(stored));
}

export async function writeHead(kv: PowKV, head: PowHead): Promise<void> {
  await kv.put(HEAD_KEY, JSON.stringify(head));
}

/**
 * Best-effort only. KV's minimum expirationTtl is 60s and reads are
 * eventually consistent (another location may not see this put for up to
 * a minute), so two isolates can both "acquire" it. It cuts duplicate
 * refreshes down; it cannot prevent them. Correctness rests on upserts
 * being idempotent by PR id and the cursor only advancing after a
 * complete sync — a duplicate refresh just repeats work.
 */
export async function tryAcquireLock(kv: PowKV, now: Date): Promise<boolean> {
  if (await kv.get(LOCK_KEY)) return false;
  await kv.put(LOCK_KEY, now.toISOString(), { expirationTtl: 60 });
  return true;
}

/**
 * Early release for short holders (the webhook), so a refresh isn't
 * blocked for the rest of the 60 s TTL. Only call after acquiring.
 */
export async function releaseLock(kv: PowKV): Promise<void> {
  await kv.delete(LOCK_KEY);
}
