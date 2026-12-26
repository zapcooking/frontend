/**
 * Sends one made-up Cook+ reminder, ending in 7 days, to the account you name. It really is
 * sent, so only name your own. Works locally too.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" \
 *     "http://localhost:5174/api/cron/test-notification?npub=npub1..."
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { nip19 } from 'nostr-tools';
import { refuseCronCall } from '$lib/cronAuth.server';
import { readLiveEnv } from '$lib/live/env.server';
import { sendReminder } from '$lib/membershipReminders.server';
import { publishEventRaw } from '$lib/rawPublish';

export const GET: RequestHandler = async ({ url, request, platform }) => {
  const refusal = refuseCronCall(request, platform);
  if (refusal) return refusal;

  let pubkey: string;
  try {
    const decoded = nip19.decode(url.searchParams.get('npub') ?? '');
    if (decoded.type !== 'npub') throw new Error('not an npub');
    pubkey = decoded.data;
  } catch {
    return json({ error: 'Name an account: ?npub=npub1...' }, { status: 400 });
  }

  const senderKey = readLiveEnv(platform, 'NOTIFICATION_PRIVATE_KEY');
  if (!senderKey) {
    return json({ error: 'NOTIFICATION_PRIVATE_KEY is not set' }, { status: 503 });
  }

  const now = Date.now();
  const end = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
  try {
    await sendReminder(
      { pubkey, subscription_end: end },
      { senderKey, publish: publishEventRaw, now }
    );
    return json({ success: true, testExpirationDate: end });
  } catch (error) {
    console.error('[Test Notification] not sent:', error);
    return json({ success: false, error: 'not sent, see the log' }, { status: 500 });
  }
};
