/**
 * Cheffy Note Review — bought credits. Non-members pay 21 sats a draft; members
 * never touch this.
 *
 * Each credit is a row in D1 (SCHEDULER_DB, migration 0015). A draft holds one
 * credit while it's being made, then uses it up or gives it back, so one credit
 * can't pay for two drafts and nobody pays for an error.
 *
 * GATED_CONTENT KV still has the unpaid invoices:
 *   nrcredit:inv:{receiveRequestId}  → CreditInvoiceMetadata JSON (TTL 48h)
 * and, from before credits were rows, only ever read now:
 *   credit:note-review:{pubkey}      → integer balance
 *   nrcredit:done:{receiveRequestId} → '1', already in that balance (TTL 7d)
 */

import type { RateDatabase } from '$lib/rateCounter.server';

export const NOTE_REVIEW_CREDIT_SATS = 21;
export const NOTE_REVIEW_CREDIT_BTC = '0.00000021';
/** Lightning invoice lifetime — an in-modal purchase, not a 24h bill. */
export const CREDIT_INVOICE_EXPIRY_SECONDS = 600;

// The 600s invoice expiry bounds when a PAYMENT can happen; this TTL
// only bounds how long a completed payment stays verifiable and
// creditable. 48h so a payer who paid and closed the modal before the
// poll observed COMPLETED can still be made whole (resume flow, next
// modal open) — a short TTL here orphans real money.
const INVOICE_TTL_SECONDS = 48 * 60 * 60;
/**
 * Longer than a draft can take (the AI stops at 60 seconds). Only matters when the
 * worker stops before giving the credit back: then it's free again after this.
 */
const HOLD_MS = 5 * 60 * 1000;

export interface CreditInvoiceMetadata {
  pubkey: string;
  receiveRequestId: string;
  createdAt: number;
  /** ms epoch — past this and unpaid, the client offers a fresh invoice. */
  expiresAt: number;
}

export type CreditKV =
  | {
      get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
      put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
    }
  | null
  | undefined;

const balanceKey = (pubkey: string) => `credit:note-review:${pubkey.toLowerCase()}`;
const invoiceKey = (id: string) => `nrcredit:inv:${id}`;
const doneKey = (id: string) => `nrcredit:done:${id}`;

// ── Dev-only in-memory fallback, for invoices ───────────────────────
const memInvoices = new Map<string, CreditInvoiceMetadata>();

/** Test hook — clears the in-memory fallback between tests. */
export function __resetNoteReviewCreditsForTests(): void {
  memInvoices.clear();
}

export type CreditDb = RateDatabase | null | undefined;

/** Refuses rather than guesses: without the table nobody's credits are known. */
function ledger(db: CreditDb): RateDatabase {
  if (!db) throw new Error('credit database not bound');
  return db;
}

/** Credits ready to use. One that's paying for a draft right now isn't counted. */
export async function getCreditBalance(
  db: CreditDb,
  kv: CreditKV,
  pubkey: string
): Promise<number> {
  await copyOldCredits(ledger(db), kv, pubkey);
  const row = await ledger(db)
    .prepare(
      `SELECT COUNT(*) AS n FROM note_review_credits
       WHERE pubkey = ? AND used_at IS NULL AND held_until <= ?`
    )
    .bind(pubkey.toLowerCase(), Date.now())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Credits bought before they were rows. The old balance is never written again, so
 * copying it is safe to repeat: the same credits get the same ids.
 */
async function copyOldCredits(db: RateDatabase, kv: CreditKV, pubkey: string): Promise<void> {
  if (!kv) return;
  const old = Math.floor(Number(await kv.get(balanceKey(pubkey))));
  if (!(old > 0)) return;
  await db
    .prepare(
      `WITH RECURSIVE numbers (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
       INSERT INTO note_review_credits (id, pubkey, created_at)
       SELECT 'old:' || ? || ':' || n, ?, ? FROM numbers WHERE true
       ON CONFLICT (id) DO NOTHING`
    )
    .bind(old, pubkey.toLowerCase(), pubkey.toLowerCase(), Date.now())
    .run();
}

export interface HeldCredit {
  id: string;
  hold: string;
}

/** Holds one credit for a draft, or returns null when none is free. */
export async function holdCredit(db: CreditDb, pubkey: string): Promise<HeldCredit | null> {
  const now = Date.now();
  const hold = crypto.randomUUID();
  // Picked and held in one statement, so two requests can't get the same credit.
  const row = await ledger(db)
    .prepare(
      `UPDATE note_review_credits SET hold = ?, held_until = ?
       WHERE id = (
         SELECT id FROM note_review_credits
         WHERE pubkey = ? AND used_at IS NULL AND held_until <= ?
         ORDER BY created_at LIMIT 1
       )
       RETURNING id`
    )
    .bind(hold, now + HOLD_MS, pubkey.toLowerCase(), now)
    .first<{ id: string }>();
  return row && { id: row.id, hold };
}

/** Use up a held credit. Call ONLY with a draft in hand: nobody pays for an error. */
export async function useCredit(db: CreditDb, { id, hold }: HeldCredit): Promise<void> {
  await ledger(db)
    .prepare('UPDATE note_review_credits SET used_at = ? WHERE id = ? AND hold = ?')
    .bind(Date.now(), id, hold)
    .run();
}

/** Give a held credit back. Does nothing if a later draft holds it. A used one stays used. */
export async function releaseCredit(db: CreditDb, { id, hold }: HeldCredit): Promise<void> {
  await ledger(db)
    .prepare(
      'UPDATE note_review_credits SET hold = NULL, held_until = 0 WHERE id = ? AND hold = ?'
    )
    .bind(id, hold)
    .run();
}

export async function storeCreditInvoice(
  kv: CreditKV,
  receiveRequestId: string,
  pubkey: string,
  expiresAt: number
): Promise<void> {
  const entry: CreditInvoiceMetadata = {
    pubkey: pubkey.toLowerCase(),
    receiveRequestId,
    createdAt: Date.now(),
    expiresAt
  };
  if (!kv) {
    memInvoices.set(invoiceKey(receiveRequestId), entry);
    return;
  }
  await kv.put(invoiceKey(receiveRequestId), JSON.stringify(entry), {
    expirationTtl: INVOICE_TTL_SECONDS
  });
}

export async function getCreditInvoice(
  kv: CreditKV,
  receiveRequestId: string
): Promise<CreditInvoiceMetadata | null> {
  if (!kv) return memInvoices.get(invoiceKey(receiveRequestId)) ?? null;
  const raw = (await kv.get(invoiceKey(receiveRequestId))) as string | null;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CreditInvoiceMetadata;
  } catch {
    return null;
  }
}

/**
 * Add the credit for a paid invoice. The invoice is the row's id, so checking the
 * same payment again, or twice at once, can't add another.
 */
export async function creditInvoicePaid(
  db: CreditDb,
  kv: CreditKV,
  receiveRequestId: string,
  pubkey: string
): Promise<{ credited: boolean; balance: number }> {
  let credited = false;
  // Paid before credits were rows: it's already in the balance that gets copied.
  if (!kv || (await kv.get(doneKey(receiveRequestId))) === null) {
    const added = await ledger(db)
      .prepare(
        `INSERT INTO note_review_credits (id, pubkey, created_at) VALUES (?, ?, ?)
         ON CONFLICT (id) DO NOTHING`
      )
      .bind(receiveRequestId, pubkey.toLowerCase(), Date.now())
      .run();
    credited = added.meta.changes > 0;
  }
  return { credited, balance: await getCreditBalance(db, kv, pubkey) };
}
