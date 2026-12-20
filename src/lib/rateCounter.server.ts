/**
 * Per-visitor request limits that count each request in one step, so requests that
 * arrive together can't share a number. Backed by D1 (SCHEDULER_DB, migration 0014).
 *
 * The address itself is never stored, only its hash with a random salt that changes at
 * midnight UTC. Old counts and salts are deleted as new requests come in, and every
 * hour by the cron worker (workers/cron).
 */

export interface RateDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = unknown>(): Promise<T | null>;
      run(): Promise<{ meta: { changes: number } }>;
    };
  };
}

export interface RateLimit {
  ip: string;
  scope: string;
  perHour: number;
  perDay: number;
}

/** Same shape as checkPerIpRateLimit's refusal. */
export interface RateLimited {
  error: 'rate_limited';
  retryAfter: number;
  scope: 'per-hour' | 'per-day';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Saves reading the salt on every request. The database has the real one. */
let saltToday: { db: RateDatabase; day: string; salt: string } | undefined;
let lastCleaned = '';

/**
 * Counts this request, unless the visitor has used up the hour or the day.
 *
 * null: go ahead. 'unavailable': it couldn't be counted, so the caller should refuse
 * with "try again soon" if the work costs money. Without a database it's unavailable,
 * except in local development, where there is nothing to protect.
 */
export async function countRequest(
  db: RateDatabase | undefined,
  { ip, scope, perHour, perDay }: RateLimit
): Promise<RateLimited | 'unavailable' | null> {
  if (!db) {
    if (import.meta.env.DEV) return null;
    console.error(`[rateCounter] no database: refusing ${scope}`);
    return 'unavailable';
  }
  try {
    const now = Date.now();
    const hour = new Date(now).toISOString().slice(0, 13);
    const day = hour.slice(0, 10);
    const midnight = Date.parse(day) + DAY_MS;

    const visitor = await sha256Hex(`${visitorAddress(ip)}:${await salt(db, day, midnight)}`);
    const hourKey = `${scope}:${hour}:${visitor}`;
    const dayKey = `${scope}:${day}:${visitor}`;

    // One write checks both limits and adds to both counts, or does neither.
    const counted = await db
      .prepare(
        `INSERT INTO rate_counts (key, count, expires_at)
         SELECT column1, 1, ? FROM (VALUES (?), (?))
         WHERE NOT EXISTS (
           SELECT 1 FROM rate_counts WHERE (key = ? AND count >= ?) OR (key = ? AND count >= ?)
         )
         ON CONFLICT (key) DO UPDATE SET count = rate_counts.count + 1`
      )
      .bind(midnight, hourKey, dayKey, hourKey, perHour, dayKey, perDay)
      .run();

    if (counted.meta.changes === 0) {
      const today = await db
        .prepare('SELECT count FROM rate_counts WHERE key = ?')
        .bind(dayKey)
        .first<{ count: number }>();
      return (today?.count ?? 0) >= perDay
        ? { error: 'rate_limited', retryAfter: DAY_MS / 1000, scope: 'per-day' }
        : { error: 'rate_limited', retryAfter: 60 * 60, scope: 'per-hour' };
    }

    if (lastCleaned !== hour) {
      lastCleaned = hour;
      // The request is already counted, so a failure here is only logged.
      await deleteOldCounts(db, now).catch((err) =>
        console.warn('[rateCounter] could not delete old counts:', err)
      );
    }
    return null;
  } catch (err) {
    console.error(`[rateCounter] could not count ${scope}:`, err);
    return 'unavailable';
  }
}

/** The day's salt, the same for every worker: the first one to save it wins. */
async function salt(db: RateDatabase, day: string, midnight: number): Promise<string> {
  if (saltToday?.db === db && saltToday.day === day) return saltToday.salt;
  const random = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await db
    .prepare(
      'INSERT INTO rate_salts (day, salt, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
    )
    .bind(day, random, midnight)
    .run();
  const row = await db
    .prepare('SELECT salt FROM rate_salts WHERE day = ?')
    .bind(day)
    .first<{ salt: string }>();
  if (!row) throw new Error('no salt');
  saltToday = { db, day, salt: row.salt };
  return row.salt;
}

/** The salt goes first: without it, a count's hash can't be matched to an address. */
export async function deleteOldCounts(db: RateDatabase, now: number): Promise<void> {
  await db.prepare('DELETE FROM rate_salts WHERE expires_at <= ?').bind(now).run();
  await db.prepare('DELETE FROM rate_counts WHERE expires_at <= ?').bind(now).run();
}

/** One IPv6 connection has a whole /64 of addresses, so the first half stands for it. */
export function visitorAddress(ip: string): string {
  const address = ip.trim().toLowerCase();
  const ipv4 = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (ipv4 || !address.includes(':')) return ipv4 ?? address;
  const [head, tail] = address.split('::');
  const groups = (part = '') => part.split(':').filter(Boolean);
  const start = groups(head);
  const end = groups(tail);
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array(zeros).fill('0'), ...end]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':');
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(input: string): Promise<string> {
  return toHex(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)))
  );
}
