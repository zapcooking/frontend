/** What a report to our own review page (/admin/reads-moderation) can be about. */
import type { ReportType } from '$lib/freshFeed/social';

export const READS_REPORT_REASONS = [
  'nsfw',
  'spam',
  'illegal',
  'profanity',
  'impersonation',
  'malware',
  'other'
] as const;
export type ReadsReportReason = (typeof READS_REPORT_REASONS)[number];

/** Each reason keeps its own name, so a report isn't taken for a repeat of a different one. */
export function readsReportReason(type: ReportType): ReadsReportReason {
  return type === 'nudity' ? 'nsfw' : type;
}
