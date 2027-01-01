import type { CountOnlyPowRepo, PowRepo, PublicPowRepo } from './config';

/**
 * One merged PR from PUBLIC_REPOS as stored in KV. Only counted totals are
 * kept — per-file lists are read during sync and discarded, never persisted.
 */
export interface PublicPrRecord {
  /** GraphQL node id — the idempotency key for upserts. */
  id: string;
  repo: PublicPowRepo;
  number: number;
  title: string;
  url: string;
  /** null for deleted ("ghost") accounts. */
  author: string | null;
  /** ISO 8601, UTC. */
  mergedAt: string;
  labels: string[];
  additions: number;
  deletions: number;
  /** additions/deletions minus files matching EXCLUDE. */
  countedAdditions: number;
  countedDeletions: number;
}

/**
 * One merged PR from COUNT_ONLY_REPOS as stored in KV. Aggregate fields only:
 * never carries title, url, PR number, labels, branch, or file paths.
 */
export interface CountOnlyPrRecord {
  /** GraphQL node id — the idempotency key for upserts. */
  id: string;
  repo: CountOnlyPowRepo;
  /** null for deleted ("ghost") accounts. */
  author: string | null;
  /** ISO 8601, UTC. */
  mergedAt: string;
  additions: number;
  deletions: number;
  /** additions/deletions minus files matching EXCLUDE. */
  countedAdditions: number;
  countedDeletions: number;
}

export type PrRecord = PublicPrRecord | CountOnlyPrRecord;

export interface LineTotals {
  prs: number;
  additions: number;
  deletions: number;
  countedAdditions: number;
  countedDeletions: number;
}

export interface ContributorEntry {
  /** 'human' is one GitHub login; 'automation' is every BOT_AUTHORS PR. */
  kind: 'human' | 'automation';
  /** GitHub login, 'ghost' for deleted accounts, or 'Automation'. */
  login: string;
  prs: number;
  countedAdditions: number;
  countedDeletions: number;
}

export interface Summary {
  /** IANA zone every date/month key below is bucketed in. */
  tz: string;
  /** Inclusive lower bound on mergedAt (UTC). */
  start: string;
  generatedAt: string;
  /** The zone-local day generatedAt fell on — streak.current is "as of" this. */
  asOfDate: string;
  /** Bots included. `contributors` counts humans only. */
  totals: LineTotals & { contributors: number; activeDays: number };
  byRepo: Record<PowRepo, LineTotals>;
  /** Sparse: only days with at least one merge. */
  daily: Record<string, Partial<Record<PowRepo, number>>>;
  /** Every month from `start` through asOfDate's month, zeros included. */
  monthly: Array<LineTotals & { month: string; byRepo: Record<PowRepo, number> }>;
  /** Humans by PR count, then one trailing Automation entry if any bot PRs. */
  contributors: ContributorEntry[];
  streak: {
    /** Consecutive days ending today, or yesterday if nothing has merged yet today. */
    current: number;
    currentStart: string | null;
    longest: number;
    longestStart: string | null;
    longestEnd: string | null;
  };
  /** 20 most recent merges from PUBLIC_REPOS, newest first. */
  recent: PublicPrRecord[];
}

/** The /api/pow response body (and the /pow page's data). */
export type PowPayload = Summary & {
  complete: boolean;
  /** Last refresh GitHub answered. */
  lastSuccessAt: string;
  /** GitHub is refusing us or no token is set: numbers are as of lastSuccessAt. */
  stale: boolean;
  /** pow:head.etag without quotes; what ?v= must equal. */
  dataVersion: string;
};

/** The /api/pow/head response body. */
export interface PowHeadPayload {
  latestId: string | null;
  updatedAt: string;
  etag: string;
}
