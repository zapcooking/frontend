/**
 * POST /api/reads/moderation/report — a person's report of an article or a post.
 *
 * Writes to the same review log as keyword hits. Does not auto-block;
 * keyword lists miss things, and a report is a queue item for review.
 * Answers `ok: true` only when the report is in the queue.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { dailyIpHash } from '$lib/ipRateLimit.server';
import { countRequest } from '$lib/rateCounter.server';
import { recordReadsReview } from '$lib/reads/moderation.server';
import { isHex64, isNaddr } from '$lib/reads/moderation';
import { READS_REPORT_REASONS } from '$lib/reads/reportReason';

const REASONS: ReadonlySet<string> = new Set(READS_REPORT_REASONS);

function clientIp(getClientAddress: () => string): string {
	try {
		return getClientAddress();
	} catch {
		return '127.0.0.1';
	}
}

export const POST: RequestHandler = async ({ request, getClientAddress, platform }) => {
	const ip = clientIp(getClientAddress);

	const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
		ip,
		scope: 'reads-mod-report',
		perHour: 8,
		perDay: 20
	});
	// A report that can't be counted is still taken.
	if (refused && refused !== 'unavailable') {
		return json(refused, { status: 429 });
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ error: 'bad_request' }, { status: 400 });
	}

	const pubkey = typeof body.pubkey === 'string' ? body.pubkey.trim().toLowerCase() : '';
	const eventId = typeof body.eventId === 'string' ? body.eventId.trim().toLowerCase() : '';
	const naddr = typeof body.naddr === 'string' ? body.naddr.trim().toLowerCase() : '';
	const reason = typeof body.reason === 'string' ? body.reason.trim().toLowerCase() : '';
	const details = typeof body.details === 'string' ? body.details.trim() : '';

	if (!isHex64(pubkey) || !REASONS.has(reason)) {
		return json({ error: 'bad_request' }, { status: 400 });
	}
	if (eventId && !isHex64(eventId)) {
		return json({ error: 'bad_request' }, { status: 400 });
	}
	if (naddr && !isNaddr(naddr)) {
		return json({ error: 'bad_request' }, { status: 400 });
	}

	const illegal = reason === 'illegal';
	if (illegal && !eventId) {
		return json({ error: 'bad_request' }, { status: 400 });
	}

	const kv = platform?.env?.GATED_CONTENT ?? null;
	// Without storage a report would only be in this process's memory.
	if (!kv && !import.meta.env.DEV) {
		console.error('[reads-moderation] no storage: report not kept');
		return json({ ok: false, error: 'not_stored' }, { status: 503 });
	}

	const recorded = await recordReadsReview(
		kv,
		{
			kind: 'report',
			eventId,
			pubkey,
			naddr,
			reason,
			details
		},
		await dailyIpHash(kv ?? platform?.env?.NOURISH_FLAGS, ip)
	);
	if (!recorded.recorded) {
		return json({ ok: false, error: 'not_stored' }, { status: 503 });
	}

	console.info('[reads-moderation] report', {
		...(illegal ? {} : { pubkey, eventId }),
		reason,
		duplicate: recorded.duplicate === true
	});

	return json({ ok: true, duplicate: recorded.duplicate === true });
};
