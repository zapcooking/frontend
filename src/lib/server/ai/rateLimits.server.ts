/**
 * Shared request limits, bounded body reading, and membership-flag helpers
 * for AI API routes.
 *
 * Counts each request against the caller's bucket first, then the site-wide
 * daily bucket (same ordering as `countFreeMessage` in cheffyTrial.server.ts).
 */

import { env } from '$env/dynamic/private';
import { countRequest, type RateDatabase, type RateLimited } from '$lib/rateCounter.server';

export interface AiRouteLimits {
  scope: string;
  siteScope: string;
  perHour: number;
  perDay: number;
  sitePerDay: number;
}

export const NOURISH_SCORE_LIMITS: AiRouteLimits = {
  scope: 'nourish-score',
  siteScope: 'nourish-score-all',
  perHour: 20,
  perDay: 60,
  sitePerDay: 500
};

export const NOURISH_SCAN_LIMITS: AiRouteLimits = {
  scope: 'nourish-scan',
  siteScope: 'nourish-scan-all',
  perHour: 10,
  perDay: 30,
  sitePerDay: 200
};

export const COOKBOOK_INTRO_LIMITS: AiRouteLimits = {
  scope: 'cookbook-intro',
  siteScope: 'cookbook-intro-all',
  perHour: 10,
  perDay: 30,
  sitePerDay: 100
};

export const EXTRACT_MEMBER_LIMITS: AiRouteLimits = {
  scope: 'extract-member',
  siteScope: 'extract-member-all',
  perHour: 15,
  perDay: 50,
  sitePerDay: 400
};

export const CHEFFY_MEMBER_LIMITS: AiRouteLimits = {
  scope: 'cheffy-member',
  siteScope: 'cheffy-member-all',
  perHour: 40,
  perDay: 120,
  sitePerDay: 1000
};

export const EXTRACT_URL_LIMITS: AiRouteLimits = {
  scope: 'extract-url',
  siteScope: 'extract-url-all',
  perHour: 8,
  perDay: 30,
  sitePerDay: 500
};

/**
 * Count one AI request for `visitor` (verified pubkey for member routes, client IP
 * for public URL import) and then against the route's site-wide daily ceiling.
 *
 * Returns null to proceed, a RateLimited object for 429, or 'unavailable' for 503.
 */
export async function countAiRequest(
  db: RateDatabase | undefined,
  visitor: string,
  limits: AiRouteLimits
): Promise<RateLimited | 'unavailable' | null> {
  const callerRefused = await countRequest(db, {
    ip: visitor,
    scope: limits.scope,
    perHour: limits.perHour,
    perDay: limits.perDay
  });
  if (callerRefused) return callerRefused;

  const siteRefused = await countRequest(db, {
    ip: 'everyone',
    scope: limits.siteScope,
    perHour: limits.sitePerDay,
    perDay: limits.sitePerDay
  });
  if (siteRefused && siteRefused !== 'unavailable') {
    console.warn(`[rateLimit] sitewide cap reached: ${limits.siteScope}`);
  }
  return siteRefused;
}

export type BoundedBodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'too-large' | 'read-error' };

/**
 * Read a request body as bytes while enforcing a strict upper bound before
 * buffering the entire stream.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<BoundedBodyResult> {
  const lengthHeader = request.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: 'too-large' };
    }
  }

  try {
    if (!request.body) {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > maxBytes) return { ok: false, reason: 'too-large' };
      return { ok: true, bytes };
    }

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: 'read-error' };
  }
}

/**
 * Check whether MEMBERSHIP_ENABLED is explicitly set to 'true'.
 */
export function isMembershipFlagEnabled(platform: any): boolean {
  const raw = (platform?.env as any)?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  return typeof raw === 'string' ? raw.toLowerCase() === 'true' : Boolean(raw);
}
