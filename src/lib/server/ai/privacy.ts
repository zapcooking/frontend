/**
 * Privacy-first logging for AI calls.
 *
 * The rule: an AI log line may say THAT a call happened and how it went,
 * never WHAT it was about. One line per call, built from an allow-list
 * of fields, each either an enum, a configured model id, or a number:
 *
 *   request id (random, per call) · feature · provider · model ·
 *   outcome (ok or a normalized error category) · HTTP status ·
 *   duration · time to first byte · request size · reply limit · token counts ·
 *   whether the reply was cut off (length or filter)
 *
 * Never logged, anywhere in the AI path: prompts, conversations, model
 * output, recipes, pantry or grocery contents, dietary preferences,
 * images or base64, user-supplied URLs, Nostr keys (public or private),
 * auth headers, credentials, raw provider error bodies. There is no user
 * identifier in the line, so it cannot be joined into a per-user trail.
 */

import { isAiError, type AiErrorCategory } from './errors';
import type { AiCutOff, AiFeature, AiProviderId } from './types';

export interface AiLogFields {
  requestId: string;
  feature: AiFeature;
  provider?: AiProviderId;
  model?: string;
  outcome: 'ok' | AiErrorCategory;
  httpStatus?: number;
  durationMs: number;
  ttfbMs?: number;
  requestChars?: number;
  maxOutputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cutOff?: AiCutOff;
}

function num(value: number | undefined): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : undefined;
}

/** `[ai] id=… feature=… …` — only allow-listed, non-content fields. */
export function formatAiLogLine(f: AiLogFields): string {
  const parts: [string, string | undefined][] = [
    ['id', f.requestId],
    ['feature', f.feature],
    ['provider', f.provider],
    ['model', f.model],
    ['outcome', f.outcome],
    ['http', num(f.httpStatus)],
    ['ms', num(f.durationMs)],
    ['ttfb_ms', num(f.ttfbMs)],
    ['req_chars', num(f.requestChars)],
    ['tokens_max', num(f.maxOutputTokens)],
    ['tokens_in', num(f.inputTokens)],
    ['tokens_out', num(f.outputTokens)],
    ['tokens_total', num(f.totalTokens)],
    ['cut_off', f.cutOff]
  ];
  return (
    '[ai] ' +
    parts
      .filter((p): p is [string, string] => typeof p[1] === 'string' && p[1].length > 0)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
  );
}

export function logAiCall(f: AiLogFields): void {
  const line = formatAiLogLine(f);
  if (f.outcome === 'ok') console.log(line);
  else console.warn(line);
}

/**
 * A log-safe description of a caught exception: its class name, plus the
 * category for an AiError. Never the message — a SyntaxError from
 * JSON.parse quotes the text it choked on, a fetch error can quote the
 * URL, and a membership-service error can quote the pubkey it was asked
 * about. The stack is dropped for the same reason (frames are fine, but
 * engines prepend the message).
 */
export function safeErrorSummary(err: unknown): string {
  if (isAiError(err)) {
    return `AiError(${err.category}${err.httpStatus ? ` http=${err.httpStatus}` : ''})`;
  }
  if (err instanceof Error) {
    // `name` is normally a class name. Clamp it anyway: a custom error
    // could set anything there.
    const name = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(err.name) ? err.name : 'Error';
    return name;
  }
  return typeof err;
}
