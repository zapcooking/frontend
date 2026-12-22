/**
 * The messages the admins get about reports: one at once for each urgent report, and one a
 * day while any report is open. They carry the reason and a link to our review page, never
 * the post, its author, its text or a link to it.
 */
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { readLiveEnv } from '$lib/live/env.server';
import { sendAdminDms, type AdminDmResult } from '$lib/live/reportAlert.server';
import { publishEventRaw } from '$lib/rawPublish';
import type { UrgentReason } from './reportReason';

/** Fixed, so nothing in a request can change where the link goes. */
const REVIEW_URL = 'https://zap.cooking/admin/reads-moderation';

const URGENT_LABELS: Record<UrgentReason, string> = {
  child_safety: 'Child safety',
  illegal: 'Illegal content'
};

export const urgentReportMessage = (reason: UrgentReason) =>
  `🚨 New report: ${URGENT_LABELS[reason]}.\nReview: ${REVIEW_URL}`;

/**
 * null when nothing is open. Rows too many to read are from before reports had summaries,
 * and the review page says when there are any, so they don't cause a message on their own.
 */
export function openReportsMessage({
  open,
  urgent,
  incomplete
}: {
  open: number;
  urgent: number;
  incomplete: boolean;
}): string | null {
  if (open === 0) return null;
  const lines = [
    `🚩 Waiting for review: ${incomplete ? 'at least ' : ''}${open}.`,
    ...(urgent ? [`🚨 Child safety or illegal content: ${urgent}.`] : []),
    `Review: ${REVIEW_URL}`
  ];
  return lines.join('\n');
}

/** Seth and the backup admin each get their own. Never throws. */
export const tellAdmins = (
  text: string,
  platform: Readonly<App.Platform> | undefined
): Promise<AdminDmResult> =>
  sendAdminDms(text, {
    senderKey: readLiveEnv(platform, 'NOTIFICATION_PRIVATE_KEY'),
    recipientPubkeys: ADMIN_PUBKEYS,
    publish: publishEventRaw
  });
