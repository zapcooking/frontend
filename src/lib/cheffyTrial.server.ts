import { CHEFFY_TRIAL_LIMIT } from './cheffyTrial';
import { countRequest } from './rateCounter.server';

export interface TrialDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = unknown>(): Promise<T | null>;
      run(): Promise<{ meta: { changes: number } }>;
    };
  };
}

/**
 * Longer than a reply can take (the AI stops at 45 seconds). Only matters when the
 * worker stops before giving the message back: then it's free again after this.
 */
const HOLD_MS = 5 * 60 * 1000;

export function validTrialRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(value);
}

export async function trialRemaining(db: TrialDatabase, pubkey: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS used FROM cheffy_trial_turns
       WHERE pubkey = ? AND (status = 'completed' OR created_at > ?)`
    )
    .bind(pubkey, Date.now() - HOLD_MS)
    .first<{ used: number }>();
  return Math.max(0, CHEFFY_TRIAL_LIMIT - Number(row?.used ?? 0));
}

/** One SQL write serializes concurrent reservations across all Workers. */
export async function reserveTrial(
  db: TrialDatabase,
  pubkey: string,
  requestId: string
): Promise<'reserved' | 'pending' | 'completed' | 'exhausted'> {
  await db
    .prepare(
      "DELETE FROM cheffy_trial_turns WHERE pubkey = ? AND status = 'pending' AND created_at <= ?"
    )
    .bind(pubkey, Date.now() - HOLD_MS)
    .run();
  const result = await db
    .prepare(
      `INSERT INTO cheffy_trial_turns (pubkey, request_id, status, created_at)
    SELECT ?, ?, 'pending', ?
    WHERE (SELECT COUNT(*) FROM cheffy_trial_turns WHERE pubkey = ?) < ?
    ON CONFLICT (pubkey, request_id) DO NOTHING`
    )
    .bind(pubkey, requestId, Date.now(), pubkey, CHEFFY_TRIAL_LIMIT)
    .run();
  if (result.meta.changes === 1) return 'reserved';
  const row = await db
    .prepare('SELECT status FROM cheffy_trial_turns WHERE pubkey = ? AND request_id = ?')
    .bind(pubkey, requestId)
    .first<{ status: 'pending' | 'completed' }>();
  return row?.status ?? 'exhausted';
}

export async function finishTrial(
  db: TrialDatabase,
  pubkey: string,
  requestId: string
): Promise<number> {
  await db
    .prepare(
      "UPDATE cheffy_trial_turns SET status = 'completed' WHERE pubkey = ? AND request_id = ? AND status = 'pending'"
    )
    .bind(pubkey, requestId)
    .run();
  return trialRemaining(db, pubkey);
}

/** Only failed attempts release reservations; successful IDs remain for deduplication. */
export async function releaseTrial(
  db: TrialDatabase,
  pubkey: string,
  requestId: string
): Promise<void> {
  await db
    .prepare(
      "DELETE FROM cheffy_trial_turns WHERE pubkey = ? AND request_id = ? AND status = 'pending'"
    )
    .bind(pubkey, requestId)
    .run();
}

/** Messages a day that one account gets back after leaving early, or after the content filter. */
export const GIVEN_BACK_A_DAY = 3;

/**
 * Leaving stops the AI call, but it has already cost something. So only a few are
 * given back; after that a message you leave is used up. The same goes for a reply the
 * provider's content filter stopped, which a cook could set off again and again.
 */
export async function releaseAfterLeaving(
  db: TrialDatabase,
  pubkey: string,
  requestId: string
): Promise<void> {
  const refused = await countRequest(db, {
    ip: pubkey,
    scope: 'cheffy-free-left',
    perHour: GIVEN_BACK_A_DAY,
    perDay: GIVEN_BACK_A_DAY
  });
  if (refused) await finishTrial(db, pubkey, requestId);
  else await releaseTrial(db, pubkey, requestId);
}

/** Room for about 20 new accounts a day behind one address, such as an office or a café. */
export const FREE_MESSAGES_PER_ADDRESS = { perHour: 30, perDay: 60 };
/** All free messages together, for a script that changes addresses. */
export const FREE_MESSAGES_A_DAY = 1000;

/**
 * Counts a free message before it costs anything. Accounts are free to make, so three
 * messages each doesn't limit a script. null: go ahead.
 */
export async function countFreeMessage(db: TrialDatabase, ip: string) {
  const refused = await countRequest(db, {
    ip,
    scope: 'cheffy-free',
    ...FREE_MESSAGES_PER_ADDRESS
  });
  if (refused) return refused;
  const site = await countRequest(db, {
    ip: 'everyone',
    scope: 'cheffy-free-all',
    perHour: FREE_MESSAGES_A_DAY,
    perDay: FREE_MESSAGES_A_DAY
  });
  if (site && site !== 'unavailable') {
    console.warn(`[Cheffy] the site's ${FREE_MESSAGES_A_DAY} free messages for today are used up`);
  }
  return site;
}
