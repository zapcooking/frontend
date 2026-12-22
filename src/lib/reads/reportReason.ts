/** What a report to our own review page (/admin/reads-moderation) can be about. */
import type { ReportType } from '$lib/freshFeed/social';

export const READS_REPORT_REASONS = [
  'child_safety',
  'nsfw',
  'spam',
  'illegal',
  'harassment',
  'profanity',
  'impersonation',
  'malware',
  'other'
] as const;
export type ReadsReportReason = (typeof READS_REPORT_REASONS)[number];

/** Never public, first on the review page, and the admins get a message at once. */
export const URGENT_REASONS = ['child_safety', 'illegal'] as const;
export type UrgentReason = (typeof URGENT_REASONS)[number];
export const isUrgentReason = (reason: unknown): reason is UrgentReason =>
  (URGENT_REASONS as readonly unknown[]).includes(reason);

/** Each reason keeps its own name, so a report isn't taken for a repeat of a different one. */
export function readsReportReason(type: ReportType): ReadsReportReason {
  return type === 'nudity' ? 'nsfw' : type;
}

/** Shown before a child safety report is sent. */
export const CHILD_SAFETY_ADVICE = [
  "We look at these first. Please don't share or save the post.",
  'If a child is in danger now, contact your local emergency services.'
];
