/**
 * Checks a survey submission against QUESTIONS. Pure, so the page and
 * /api/survey use the same rules. Only known question ids and known
 * choices pass; every question not marked optional must be answered; text is trimmed and at
 * most MAX_ANSWER_LENGTH characters.
 */
import { MAX_ANSWER_LENGTH, QUESTIONS } from './questions';

/**
 * Largest request body /api/survey reads. Four 1,000-character answers at 3 bytes a
 * character (CJK) are about 12.2 KB as JSON, so they fit; survey.test.ts checks it.
 */
export const MAX_BODY_BYTES = 16 * 1024;

export type SurveyAnswers = Record<string, string>;

export type ValidationResult =
  | { ok: true; answers: SurveyAnswers; callOk: boolean }
  | { ok: false; error: 'bad_request' | 'unknown_question' | 'bad_choice' | 'too_long' | 'missing_answer' };

export function validateSubmission(body: unknown): ValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'bad_request' };
  }
  // Only `answers` and `call_ok` are read. Anything else, a pubkey included, is ignored.
  const { answers, call_ok } = body as { answers?: unknown; call_ok?: unknown };
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return { ok: false, error: 'bad_request' };
  }
  if (call_ok !== undefined && typeof call_ok !== 'boolean') {
    return { ok: false, error: 'bad_request' };
  }

  const known = new Map(QUESTIONS.map((q) => [q.id, q]));
  for (const id of Object.keys(answers)) {
    if (!known.has(id)) return { ok: false, error: 'unknown_question' };
  }

  const clean: SurveyAnswers = {};
  for (const question of QUESTIONS) {
    const optional = question.type === 'text' && question.optional === true;
    const value = (answers as Record<string, unknown>)[question.id];
    if (value === undefined || value === null) {
      if (!optional) return { ok: false, error: 'missing_answer' };
      clean[question.id] = '';
      continue;
    }
    if (typeof value !== 'string') return { ok: false, error: 'bad_request' };
    if (question.type === 'choice') {
      if (!question.options.some((o) => o.id === value)) return { ok: false, error: 'bad_choice' };
      clean[question.id] = value;
    } else {
      const text = value.trim();
      if (text.length > MAX_ANSWER_LENGTH) return { ok: false, error: 'too_long' };
      if (text.length === 0 && !optional) return { ok: false, error: 'missing_answer' };
      clean[question.id] = text;
    }
  }
  return { ok: true, answers: clean, callOk: call_ok === true };
}
