/**
 * POST /api/reads/moderation/report — a person's report of a post, an article or a person,
 * from the website or the apps. No sign-in. It waits at /admin/reads-moderation for a
 * person to review; a report never blocks or hides anything by itself.
 *
 *   Body: { pubkey, eventId?, naddr?, event?, app?, reason, details? }
 *     pubkey   the author, hex. With no eventId or naddr, the person is reported.
 *     eventId  the post, hex
 *     naddr    an article's or recipe's address
 *     event    { kind, created_at, tags, content } of the post, to prove its address. Not stored.
 *              Without it the report is kept, and its address is marked as not checked.
 *     app      'web', 'android' or 'ios'. Anything else is left out, and the report is kept.
 *     reason   one of READS_REPORT_REASONS
 *     details  the reporter's note; the first 500 characters are kept
 *   200 { ok: true }          stored. Only this means "sent".
 *   400 { error }             something above is missing or wrong
 *   429 { error, retryAfter } more than 8 an hour or 20 a day from one connection
 *   503 { ok: false, error: 'not_stored' }  try again
 *
 * child_safety and illegal are urgent: the sender must never publish them, we keep nothing
 * about who reported, and the admins get a message at once. They take a post by eventId
 * only, because an address can carry words from the title.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { dailyIpHash } from '$lib/ipRateLimit.server';
import { countRequest } from '$lib/rateCounter.server';
import { recordReadsReview } from '$lib/reads/moderation.server';
import { isHex64, isNaddr } from '$lib/reads/moderation';
import { checkReportedAddress } from '$lib/reads/reportedAddress';
import { readReportApp } from '$lib/reads/reportApp';
import { READS_REPORT_REASONS, isUrgentReason } from '$lib/reads/reportReason';
import { tellAdmins, urgentReportMessage } from '$lib/reads/reportMessages.server';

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

	const urgent = isUrgentReason(reason);
	if (urgent && naddr && !eventId) {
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
			// Storage drops it again for an urgent report.
			...checkReportedAddress({ eventId, pubkey, naddr, event: body.event }),
			app: readReportApp(body.app),
			reason,
			details
		},
		await dailyIpHash(kv ?? platform?.env?.NOURISH_FLAGS, ip)
	);
	if (!recorded.recorded) {
		return json({ ok: false, error: 'not_stored' }, { status: 503 });
	}

	console.info('[reads-moderation] report', {
		...(urgent ? {} : { pubkey, eventId }),
		reason
	});

	if (isUrgentReason(reason)) {
		// Every one, repeats too. If it can't go out, tomorrow's message still counts the report.
		const told = tellAdmins(urgentReportMessage(reason), platform);
		if (platform?.ctx) platform.ctx.waitUntil(told);
		else await told;
	}

	return json({ ok: true });
};
