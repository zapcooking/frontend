/**
 * zap-cooking-cron — two triggers, routed on event.cron:
 *
 *   "0 9 * * *"  daily Cook+ reminders, and a message to the admins when
 *                they fail (membershipCheck.ts),
 *                plus the account-deletion digest to the admin account
 *                and the admins' message about reports still open
 *   "* * * * *"  scheduled-posts sweep/broadcast (spec §6)
 *                plus the Go live sweep (ends abandoned and over-long
 *                live sessions; see src/lib/live/sweep.server.ts)
 *                and, on the hour, deleting old request counts, so
 *                yesterday's are gone soon after midnight UTC, and
 *                blog recipe lists nobody has opened for 30 days
 *
 * Anything that isn't the minutely cron falls through to the daily
 * jobs, preserving the original worker's behavior for the daily
 * trigger and for manual `wrangler triggers` invocations.
 */

import { sweepDueEvents, SWEEP_PUBLISH_OPTIONS } from './sweep';
import { publishEventRaw } from './publisher';
import { runDeletionDigest } from './deletionDigest';
import { runMembershipCheck } from './membershipCheck';
import { ADMIN_PUBKEY, ADMIN_PUBKEYS } from '../../src/lib/adminAuth';
import { deleteOldCounts } from '../../src/lib/rateCounter.server';
import { deleteUnusedLists } from '../../src/lib/blogImport/list.server';

export const MINUTELY_CRON = '* * * * *';
export const DAILY_CRON = '0 9 * * *';

const checkExpiringMemberships = (env) =>
  runMembershipCheck({
    secret: env.CRON_SECRET,
    senderKey: env.NOTIFICATION_PRIVATE_KEY,
    recipientPubkeys: ADMIN_PUBKEYS,
    publish: publishEventRaw
  });

async function deletionDigest(env) {
  if (!env.SCHEDULER_DB) {
    console.error('[Deletion Digest] SCHEDULER_DB not configured — skipping');
    return;
  }
  try {
    const result = await runDeletionDigest({
      db: env.SCHEDULER_DB,
      senderKey: env.NOTIFICATION_PRIVATE_KEY,
      recipientPubkey: ADMIN_PUBKEY,
      publish: (event, relays) => publishEventRaw(event, relays)
    });
    if (result === 'no-sender-key') {
      console.error(
        '[Deletion Digest] deletion requests are pending but NOTIFICATION_PRIVATE_KEY is not set on this worker — nobody was told'
      );
    } else {
      console.log('[Deletion Digest]', result);
    }
  } catch (error) {
    console.error('[Deletion Digest] failed:', error?.message ?? error);
  }
}

/**
 * Tells the admins how many reports are still open. The reports are in the Pages
 * project's KV, so it does the work, as with the live sweep below.
 */
async function reportDigest(env) {
  if (!env.CRON_SECRET) throw new Error('CRON_SECRET not configured');
  const response = await fetch('https://zap.cooking/api/cron/report-digest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CRON_SECRET.trim()}` },
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) throw new Error(`endpoint answered ${response.status}`);
  console.log('[ReportDigest]', JSON.stringify(await response.json()));
}

/**
 * `publishImpl` is injectable so a test can see exactly what the sweep
 * hands the publisher; production always uses publishEventRaw.
 */
export async function runSweepTick(env, publishImpl = publishEventRaw) {
  if (!env.SCHEDULER_DB || !env.SCHEDULE_ENC_KEY) {
    console.error('[Sweep] SCHEDULER_DB / SCHEDULE_ENC_KEY not configured — skipping tick');
    return;
  }

  // Raw-WebSocket publisher (publisher.ts) — NOT nostr-tools. Its
  // inbound-frame queue relies on MessageChannel, which is undefined
  // in the Workers runtime, so it drops every frame after the first;
  // relays that preface OK with AUTH (pantry/khatru) always "timed
  // out". publishEventRaw awaits the id-matched OK per relay, closes
  // sockets in every path, and throws the first relay's verbatim
  // failure reason when nothing accepts — which sweep.ts records as
  // last_error.
  //
  // SWEEP_PUBLISH_OPTIONS (sweep.ts) makes each row settle early: a
  // grace period after the first OK true, or a hard cap, instead of
  // waiting out a silent relay. The deletion digest above does not opt
  // in and still waits for every relay.
  const summary = await sweepDueEvents({
    db: env.SCHEDULER_DB,
    encKeyHex: env.SCHEDULE_ENC_KEY,
    publish: (event, relays) => publishImpl(event, relays, SWEEP_PUBLISH_OPTIONS)
  });
  if (summary.due > 0) console.log('[Sweep]', JSON.stringify(summary));
}

/**
 * Go live sweep. The work is done by the Pages project, which holds the
 * Stream token and the session code: this worker only knocks once a
 * minute. CRON_SECRET must be set on BOTH this worker and the Pages
 * project (the endpoint refuses without it).
 */
async function runLiveSweepTick(env) {
  if (!env.CRON_SECRET) {
    console.error('[LiveSweep] CRON_SECRET not configured on the cron worker — skipping tick');
    return;
  }
  const response = await fetch('https://zap.cooking/api/cron/live-sweep', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CRON_SECRET.trim()}` },
    signal: AbortSignal.timeout(25_000)
  });
  if (!response.ok) {
    console.error(`[LiveSweep] endpoint answered ${response.status}`);
    return;
  }
  const summary = await response.json();
  // Quiet when there was nothing to look at; counts only otherwise.
  const acted =
    summary.examined > 0 ||
    summary.retried?.deleted > 0 ||
    summary.retried?.pending > 0 ||
    summary.orphans?.candidates > 0 ||
    summary.rowsDeleted > 0 ||
    summary.outOfTime;
  if (acted) console.log('[LiveSweep]', JSON.stringify(summary));
}

/**
 * Old request counts and their salt (src/lib/rateCounter.server.ts). New requests
 * delete them too, but this doesn't wait for one.
 */
export async function cleanRateCounts(event, env) {
  if (new Date(event.scheduledTime).getUTCMinutes() !== 0) return;
  if (!env.SCHEDULER_DB) throw new Error('SCHEDULER_DB not configured');
  await deleteOldCounts(env.SCHEDULER_DB, Date.now());
}

/**
 * Blog recipe lists that their cooks haven't opened for 30 days
 * (src/lib/blogImport/list.server.ts). Needs migration 0018.
 */
export async function cleanBlogLists(event, env) {
  if (new Date(event.scheduledTime).getUTCMinutes() !== 0) return;
  if (!env.SCHEDULER_DB) throw new Error('SCHEDULER_DB not configured');
  const deleted = await deleteUnusedLists(
    env.SCHEDULER_DB,
    Math.floor(event.scheduledTime / 1000)
  );
  if (deleted > 0) console.log(`[BlogLists] deleted ${deleted} unused`);
}

/**
 * Trigger router, exported for tests: the minutely cron must never
 * hit the membership endpoint or send the digest, and the daily cron
 * must never run either sweep. `impl` is injectable so tests can assert
 * exactly that. The daily jobs are independent — one failing must not
 * stop the other.
 */
export async function dispatchScheduled(event, env, impl) {
  if (event.cron === MINUTELY_CRON) {
    // Independent jobs: a failure or a slow run in one must not stop the
    // other. Failures are logged here because allSettled swallows them.
    const results = await Promise.allSettled([
      impl.sweep(env),
      impl.liveSweep(env),
      impl.rateCounts(event, env),
      impl.blogLists(event, env)
    ]);
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.error(
          `[${['Sweep', 'LiveSweep', 'RateCounts', 'BlogLists'][i]}] tick failed:`,
          result.reason?.message ?? result.reason
        );
      }
    }
    return;
  }
  const [membership, , reports] = await Promise.allSettled([
    impl.membership(env),
    impl.deletionDigest(env),
    impl.reportDigest(env)
  ]);
  if (membership.status === 'rejected') {
    console.error('[Reminders] failed:', membership.reason?.message ?? membership.reason);
  }
  if (reports.status === 'rejected') {
    console.error('[ReportDigest] failed:', reports.reason?.message ?? reports.reason);
  }
}

export default {
  async scheduled(event, env, ctx) {
    await dispatchScheduled(event, env, {
      sweep: runSweepTick,
      liveSweep: runLiveSweepTick,
      rateCounts: cleanRateCounts,
      blogLists: cleanBlogLists,
      membership: checkExpiringMemberships,
      deletionDigest,
      reportDigest
    });
  }
};
