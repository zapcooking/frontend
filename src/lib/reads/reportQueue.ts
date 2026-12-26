/** What /admin/reads-moderation shows, as its API sends it. */
import type { ReportApp } from './reportApp';

export interface ReportNote {
  at: string;
  reason: string;
  text: string;
}

export interface ReportedItem {
  id: string;
  urgent: boolean;
  /** Empty when a person was reported, or an article by its address. */
  eventId: string;
  pubkey: string;
  naddr: string;
  /** Known to be this post's ($lib/reads/reportedAddress). */
  addressChecked: boolean;
  /** How many reports, in all and for each reason. */
  count: number;
  reasons: Record<string, number>;
  /** For each app. Reports that didn't say are only in `count`. */
  apps: Partial<Record<ReportApp, number>>;
  first: string;
  last: string;
  notes: ReportNote[];
  /** Older notes that aren't in `notes`. The page asks for them on a click. */
  moreNotes: number;
  open: boolean;
  /** Still here when a later report opened it again. */
  handled?: { by: string; at: string };
}

export interface KeywordHit {
  pubkey: string;
  eventId: string;
  matchedTerm?: string;
  field?: string;
  createdAt: string;
}

export interface ReportQueue {
  /** Child safety, then illegal content, then the rest; the newest first in each. */
  open: ReportedItem[];
  handled: ReportedItem[];
  /** All of them, when there are more than are listed. */
  openTotal: number;
  handledTotal: number;
  hits: KeywordHit[];
  /** Some rows were too many to read, so there may be more than this. */
  incomplete: boolean;
}
