/**
 * /api/admin/reads-moderation — view/edit Reads blocklists and review log.
 *
 * GET  → { lists, queue, defaults }; `queue` is null when the reports can't be read
 * POST → mutate lists:
 *   { action: 'save', lists }
 *   { action: 'block-pubkey', pubkey }
 *   { action: 'unblock-pubkey', pubkey }
 * or a report:
 *   { action: 'handle-report', id, upTo, seen }  the reports the admin was shown: the
 *                                              newest one's time, and how many
 *   { action: 'report-notes', id, upTo, skip }   older notes, after the first `skip`
 *   { action: 'reopen-report', id }
 *
 * NIP-98 auth, same as /api/admin/promos.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { verifyNip98 } from '$lib/nip98.server';
import {
	addBlockedPubkey,
	loadReadsModerationLists,
	saveReadsModerationLists,
	type ReadsModerationKV
} from '$lib/reads/moderation.server';
import { DEFAULT_READS_MODERATION, type ReadsModerationLists } from '$lib/reads/moderationConfig';
import { isHex64, isNaddr } from '$lib/reads/moderation';
import {
	handleReport,
	moreReportNotes,
	readReportQueue,
	reopenReport
} from '$lib/reads/reportQueue.server';

function kvOf(platform: App.Platform | undefined): ReadsModerationKV {
	return platform?.env?.GATED_CONTENT ?? null;
}

function sanitizeLists(raw: unknown): ReadsModerationLists | null {
	if (!raw || typeof raw !== 'object') return null;
	const v = raw as Record<string, unknown>;
	if (
		!Array.isArray(v.blockedPubkeys) ||
		!Array.isArray(v.blockedEventIds) ||
		!Array.isArray(v.blockedNaddrs) ||
		!Array.isArray(v.denylist)
	) {
		return null;
	}
	const pubkeys = v.blockedPubkeys.filter((x): x is string => typeof x === 'string' && isHex64(x));
	const eventIds = v.blockedEventIds.filter((x): x is string => typeof x === 'string' && isHex64(x));
	const naddrs = v.blockedNaddrs.filter((x): x is string => typeof x === 'string' && isNaddr(x));
	const denylist = v.denylist
		.filter((x): x is string => typeof x === 'string')
		.map((s) => s.trim())
		.filter(Boolean)
		.slice(0, 200);
	return { blockedPubkeys: pubkeys, blockedEventIds: eventIds, blockedNaddrs: naddrs, denylist };
}

export const GET: RequestHandler = async ({ request, platform }) => {
	const auth = await verifyNip98(request, { expectedPubkeys: ADMIN_PUBKEYS });
	if (!auth.ok) {
		return json({ error: 'forbidden' }, { status: 403 });
	}
	const kv = kvOf(platform);
	const [lists, queue] = await Promise.all([
		loadReadsModerationLists(kv),
		readReportQueue(kv).catch((err) => {
			console.error('[reads-moderation] review log read failed:', err);
			return null;
		})
	]);
	return json({
		lists,
		queue,
		defaults: DEFAULT_READS_MODERATION
	});
};

export const POST: RequestHandler = async ({ request, platform }) => {
	const bodyBytes = new Uint8Array(await request.arrayBuffer());
	const auth = await verifyNip98(request, {
		expectedPubkeys: ADMIN_PUBKEYS,
		bodyBytes
	});
	if (!auth.ok) {
		return json({ error: 'forbidden' }, { status: 403 });
	}

	let body: { action?: string; lists?: unknown; pubkey?: string; id?: unknown; upTo?: unknown; seen?: unknown; skip?: unknown };
	try {
		body = JSON.parse(new TextDecoder().decode(bodyBytes)) as typeof body;
	} catch {
		return json({ error: 'Invalid JSON' }, { status: 400 });
	}

	const kv = kvOf(platform);

	try {
		if (body.action === 'save') {
			const lists = sanitizeLists(body.lists);
			if (!lists) return json({ error: 'invalid_lists' }, { status: 400 });
			const next = await saveReadsModerationLists(kv, lists);
			console.log(`[admin.reads-moderation] save by=${auth.pubkey}`);
			return json({ success: true, lists: next });
		}

		if (body.action === 'block-pubkey') {
			const pubkey = String(body.pubkey || '').trim().toLowerCase();
			if (!isHex64(pubkey)) return json({ error: 'invalid_pubkey' }, { status: 400 });
			const next = await addBlockedPubkey(kv, pubkey);
			console.log(`[admin.reads-moderation] block-pubkey ${pubkey} by=${auth.pubkey}`);
			return json({ success: true, lists: next });
		}

		if (body.action === 'unblock-pubkey') {
			const pubkey = String(body.pubkey || '').trim().toLowerCase();
			if (!isHex64(pubkey)) return json({ error: 'invalid_pubkey' }, { status: 400 });
			const current = await loadReadsModerationLists(kv);
			const next = await saveReadsModerationLists(kv, {
				...current,
				blockedPubkeys: current.blockedPubkeys.filter((p) => p !== pubkey)
			});
			console.log(`[admin.reads-moderation] unblock-pubkey ${pubkey} by=${auth.pubkey}`);
			return json({ success: true, lists: next });
		}

		if (body.action === 'handle-report') {
			const handled = await handleReport(kv, {
				id: body.id,
				upTo: body.upTo,
				seen: body.seen,
				by: auth.pubkey
			});
			if (!handled) return json({ error: 'invalid_report' }, { status: 400 });
			console.log(`[admin.reads-moderation] handled ${body.id} by=${auth.pubkey}`);
			return json({ success: true, handled });
		}

		if (body.action === 'report-notes') {
			const more = await moreReportNotes(kv, { id: body.id, skip: body.skip, upTo: body.upTo });
			return more ? json(more) : json({ error: 'invalid_report' }, { status: 400 });
		}

		if (body.action === 'reopen-report') {
			if (!(await reopenReport(kv, body.id))) {
				return json({ error: 'invalid_report' }, { status: 400 });
			}
			console.log(`[admin.reads-moderation] reopened ${body.id} by=${auth.pubkey}`);
			return json({ success: true });
		}

		return json({ error: 'Unknown action' }, { status: 400 });
	} catch (err) {
		console.error('[admin.reads-moderation] error:', err);
		return json({ error: 'server_error' }, { status: 500 });
	}
};
