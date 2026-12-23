/**
 * The check for Strike's webhooks: only a message signed with STRIKE_WEBHOOK_SECRET is
 * handled, in every environment.
 *
 * Strike sends again after any answer that isn't 2xx, for about 9 days, so a payment that
 * arrives while a setting is missing is handled once the setting is there.
 */
import { json } from '@sveltejs/kit';
import { readLiveEnv } from '$lib/live/env.server';
import { handleWebhook } from '$lib/strikeService.server';

/** The refusal to answer with, or null when the message is really from Strike. */
export async function refuseUnlessFromStrike(
  request: Request,
  rawBody: string,
  platform: Readonly<App.Platform> | undefined,
  tag: string
): Promise<Response | null> {
  for (const name of ['STRIKE_WEBHOOK_SECRET', 'STRIKE_API_KEY']) {
    if (!readLiveEnv(platform, name)) {
      console.error(`[${tag}] ${name} not configured; refusing the webhook`);
      return json({ error: 'Service unavailable' }, { status: 503 });
    }
  }
  try {
    await handleWebhook(rawBody, request.headers.get('x-webhook-signature') || '', platform);
    return null;
  } catch (error) {
    console.error(`[${tag}] Signature verification failed:`, error);
    return json({ error: 'Invalid webhook signature' }, { status: 401 });
  }
}
