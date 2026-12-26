/**
 * Sends the Cook+ reminders that are due. The zap-cooking-cron worker calls it every day
 * at 09:00 UTC (workers/cron), and tells the admins when it fails.
 *
 * DON'T CALL IT TO TEST: it messages real members.
 *
 * Authorization: Bearer <CRON_SECRET>. Refuses when the secret isn't set.
 *
 * Anything that went wrong is an error status with `success: false`. The answer has counts
 * only, never a member's key.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { refuseCronCall } from '$lib/cronAuth.server';
import { listAllMembers } from '$lib/founderRegistration.server';
import { readLiveEnv } from '$lib/live/env.server';
import { sendReminders } from '$lib/membershipReminders.server';
import { publishEventRaw } from '$lib/rawPublish';

export const POST: RequestHandler = async ({ request, platform }) => {
  const refusal = refuseCronCall(request, platform);
  if (refusal) return refusal;
  const answer = (body: object, status = 200) =>
    json(body, { status, headers: { 'Cache-Control': 'no-store' } });

  const apiSecret = readLiveEnv(platform, 'RELAY_API_SECRET');
  const senderKey = readLiveEnv(platform, 'NOTIFICATION_PRIVATE_KEY');
  const db = platform?.env?.SCHEDULER_DB;
  if (!apiSecret || !senderKey || !db) {
    console.error('[Reminders] a setting is missing:', {
      RELAY_API_SECRET: !!apiSecret,
      NOTIFICATION_PRIVATE_KEY: !!senderKey,
      SCHEDULER_DB: !!db
    });
    return answer({ success: false, error: 'not_configured' }, 503);
  }

  try {
    const members = await listAllMembers(apiSecret);
    const summary = await sendReminders({ members, db, senderKey, publish: publishEventRaw });
    const success = summary.failed === 0;
    return answer({ success, ...summary }, success ? 200 : 500);
  } catch (error) {
    console.error('[Reminders] failed:', error);
    return answer({ success: false, error: 'internal' }, 500);
  }
};

export const GET = POST;
