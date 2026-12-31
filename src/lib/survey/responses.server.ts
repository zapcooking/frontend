/**
 * Survey answers in SCHEDULER_DB (migrations/scheduler/0019_create_survey_responses.sql).
 * Used by /api/survey (the person), /api/admin/survey (staff) and account deletion.
 *
 * Nothing here logs answers or pubkeys, and nothing publishes them.
 */
import { SURVEY_PLACES } from './questions';
import type { SurveyAnswers } from './validate';

export type SurveyStatus = 'new' | 'paid' | 'declined';
export const SURVEY_STATUSES: readonly SurveyStatus[] = ['new', 'paid', 'declined'];

export interface SurveyResponseRow {
  survey_id: string;
  pubkey: string;
  answers: SurveyAnswers;
  call_ok: boolean;
  status: SurveyStatus;
  created_at: number;
  updated_at: number;
}

type D1 = NonNullable<NonNullable<App.Platform['env']>['SCHEDULER_DB']>;

/** A place is taken by any answer that hasn't been declined. */
const TAKEN = `SELECT COUNT(*) FROM survey_responses WHERE survey_id = ? AND status != 'declined'`;

/** The env flag: on only when exactly "true". */
export function surveyEnabled(value: string | undefined): boolean {
  return value === 'true';
}

export async function placesLeft(db: D1, surveyId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT (${TAKEN}) AS n`).bind(surveyId).first<{ n: number }>();
  return (row?.n ?? 0) < SURVEY_PLACES;
}

export type SaveResult = 'saved' | 'already_answered' | 'full';

/**
 * Store one person's answers, if a place is free. The place check is in the
 * INSERT itself: SQLite (and D1) runs one statement at a time, so two people
 * sending at once can't both take the last place. A second answer from the
 * same account hits the primary key and changes nothing.
 */
export async function saveResponse(
  db: D1,
  row: { surveyId: string; pubkey: string; answers: SurveyAnswers; callOk: boolean },
  now: number
): Promise<SaveResult> {
  const result = await db
    .prepare(
      `INSERT INTO survey_responses
         (survey_id, pubkey, answers, call_ok, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'new', ?, ?
       WHERE (${TAKEN}) < ?
       ON CONFLICT (survey_id, pubkey) DO NOTHING`
    )
    .bind(
      row.surveyId,
      row.pubkey,
      JSON.stringify(row.answers),
      row.callOk ? 1 : 0,
      now,
      now,
      row.surveyId,
      SURVEY_PLACES
    )
    .run();
  if (result.meta.changes > 0) return 'saved';

  const existing = await db
    .prepare('SELECT 1 AS found FROM survey_responses WHERE survey_id = ? AND pubkey = ?')
    .bind(row.surveyId, row.pubkey)
    .first<{ found: number }>();
  return existing ? 'already_answered' : 'full';
}

interface StoredRow extends Omit<SurveyResponseRow, 'answers' | 'call_ok'> {
  answers: string;
  call_ok: number;
}

function parseAnswers(raw: string): SurveyAnswers {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Every answer to one survey, oldest first: the order places were taken in. */
export async function listResponses(db: D1, surveyId: string): Promise<SurveyResponseRow[]> {
  const { results } = await db
    .prepare(
      'SELECT * FROM survey_responses WHERE survey_id = ? ORDER BY created_at ASC, pubkey ASC LIMIT 500'
    )
    .bind(surveyId)
    .all<StoredRow>();
  return results.map((r) => ({ ...r, answers: parseAnswers(r.answers), call_ok: r.call_ok === 1 }));
}

export type StatusChange = 'updated' | 'not_found' | 'full';

/**
 * Staff marks an answer paid or declined, or puts it back to new. Leaving
 * 'declined' takes a place again, so it only happens while one is free:
 * checked in the same UPDATE, like the INSERT.
 */
export async function setResponseStatus(
  db: D1,
  surveyId: string,
  pubkey: string,
  status: SurveyStatus,
  now: number
): Promise<StatusChange> {
  const result = await db
    .prepare(
      `UPDATE survey_responses SET status = ?, updated_at = ?
       WHERE survey_id = ? AND pubkey = ?
         AND (status != 'declined' OR ? = 'declined' OR (${TAKEN}) < ?)`
    )
    .bind(status, now, surveyId, pubkey, status, surveyId, SURVEY_PLACES)
    .run();
  if (result.meta.changes > 0) return 'updated';

  const existing = await db
    .prepare('SELECT 1 AS found FROM survey_responses WHERE survey_id = ? AND pubkey = ?')
    .bind(surveyId, pubkey)
    .first<{ found: number }>();
  return existing ? 'full' : 'not_found';
}

/** Account deletion: every survey's answers for this account. */
export async function deleteSurveyResponses(db: D1, pubkey: string): Promise<number> {
  const result = await db.prepare('DELETE FROM survey_responses WHERE pubkey = ?').bind(pubkey).run();
  return result.meta.changes;
}
