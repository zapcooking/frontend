/**
 * Asks the website to send the Cook+ reminders, and tells the admins when that fails.
 *
 * The message is sent from here, not from the website, so it still goes out when the
 * website is what failed. It never says who: only what went wrong, in words from this file.
 */
import { sendAdminDms, type AdminDmResult } from '../../src/lib/live/reportAlert.server';
import type { PublishOptions } from '../../src/lib/rawPublish';

const URL = 'https://zap.cooking/api/cron/check-expiring-memberships';
/** One reminder can take 20 seconds when no relay answers. */
export const CHECK_TIMEOUT_MS = 5 * 60 * 1000;

export interface MembershipCheckDeps {
  secret: string | undefined;
  /** Hex or nsec. The notification account's key. */
  senderKey: string | undefined;
  recipientPubkeys: readonly string[];
  publish: (event: any, relays: string[], opts?: PublishOptions) => Promise<number>;
  timeoutMs?: number;
}

export const failureText = (reason: string) =>
  `⚠️ The daily Cook+ reminder check failed: ${reason}. A member may not have been reminded that their membership is ending. The Cloudflare logs for zap-cooking-cron and the website say more.`;

/** null when all went well, otherwise why not. */
async function runCheck({ secret, timeoutMs }: MembershipCheckDeps): Promise<string | null> {
  if (!secret?.trim()) return 'CRON_SECRET is not set on the scheduler';
  // Also covers an answer that starts and then stalls.
  const signal = AbortSignal.timeout(timeoutMs ?? CHECK_TIMEOUT_MS);
  let status: number;
  let body: string;
  try {
    const response = await fetch(URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret.trim()}` },
      signal
    });
    status = response.status;
    body = await response.text();
  } catch {
    return signal.aborted ? 'the website took too long' : 'the website could not be reached';
  }
  let result: { success?: unknown; failed?: unknown } | null = null;
  try {
    result = JSON.parse(body);
  } catch {
    // Judged below.
  }
  const failed = Number(result?.failed);
  if (failed > 0) return `${failed} reminder${failed === 1 ? ' was' : 's were'} not sent`;
  if (status !== 200) return `the website answered ${status}`;
  if (result === null || typeof result !== 'object') return "the website's answer made no sense";
  if (result.success !== true) return 'the website said it did not work';
  console.log('[Reminders]', JSON.stringify(result));
  return null;
}

export async function runMembershipCheck(
  deps: MembershipCheckDeps
): Promise<'ok' | { reason: string; alert: AdminDmResult }> {
  const reason = await runCheck(deps);
  if (reason === null) return 'ok';
  console.error('[Reminders] failed:', reason);
  const alert = await sendAdminDms(failureText(reason), deps);
  if (alert !== 'sent') console.error('[Reminders] nobody was told:', alert);
  return { reason, alert };
}
