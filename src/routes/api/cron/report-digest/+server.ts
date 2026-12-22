/**
 * POST /api/cron/report-digest — tells the admins how many reports are still open.
 *
 *   Auth: Authorization: Bearer <CRON_SECRET>. Refuses when the secret isn't set.
 *   200:  { result: 'sent' | 'nothing-open', open, urgent }
 *
 * Called once a day by the zap-cooking-cron worker, which logs any other answer.
 */
import { json, type RequestHandler } from '@sveltejs/kit';
import { readLiveEnv } from '$lib/live/env.server';
import { openReportsMessage, tellAdmins } from '$lib/reads/reportMessages.server';
import { countOpenReports } from '$lib/reads/reportQueue.server';

const NO_STORE = { 'Cache-Control': 'no-store' };

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const POST: RequestHandler = async ({ request, platform }) => {
  const answer = (body: object, status = 200) => json(body, { status, headers: NO_STORE });

  const secret = readLiveEnv(platform, 'CRON_SECRET');
  if (!secret) {
    console.error('[ReportDigest] CRON_SECRET not configured; refusing to run');
    return answer({ error: 'not_configured' }, 503);
  }
  const header = request.headers.get('Authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!given || !sameSecret(given, secret)) return answer({ error: 'unauthorized' }, 401);

  const kv = platform?.env?.GATED_CONTENT;
  if (!kv) {
    console.error('[ReportDigest] no storage');
    return answer({ error: 'not_configured' }, 503);
  }

  try {
    const { open, urgent, incomplete } = await countOpenReports(kv);
    const message = openReportsMessage({ open, urgent, incomplete });
    if (!message) return answer({ result: 'nothing-open', open, urgent });
    const result = await tellAdmins(message, platform);
    return answer({ result, open, urgent }, result === 'sent' ? 200 : 500);
  } catch (err) {
    console.error('[ReportDigest] failed:', err);
    return answer({ error: 'internal' }, 500);
  }
};
