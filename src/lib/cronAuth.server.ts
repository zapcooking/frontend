/**
 * The check for the jobs under /api/cron: only a caller with CRON_SECRET may run them, and
 * without that setting nobody may.
 */
import { json } from '@sveltejs/kit';
import { readLiveEnv } from '$lib/live/env.server';

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The refusal to answer with, or null when the caller may go on. */
export function refuseCronCall(
  request: Request,
  platform: Readonly<App.Platform> | undefined
): Response | null {
  const headers = { 'Cache-Control': 'no-store' };
  const secret = readLiveEnv(platform, 'CRON_SECRET');
  if (!secret) {
    console.error('[Cron] CRON_SECRET not configured; refusing to run');
    return json({ error: 'not_configured' }, { status: 503, headers });
  }
  const header = request.headers.get('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!sameSecret(given, secret)) {
    return json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  return null;
}
