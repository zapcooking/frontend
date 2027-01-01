/**
 * Name search over Brainstorm's NIP-50 search relay
 * (wss://search.brainstorm.world, software: NosFabrica/vespa-relay).
 *
 * The name index beside Primal's cache (which still serves the feed and
 * profile pages). The relay ranks through a web of trust: a query
 * must name an observer pubkey, authors below its trust floor are
 * dropped, and new or unscored accounts do not appear. We always send
 * the relay's own house observer, so nothing about the person typing —
 * not even their public key — is tied to a search.
 *
 * Rules that shape this module (verified against the live relay,
 * 2026-11-17 — see docs/handoffs/name-search-brainstorm.md):
 *  - a search without `observer:<64-hex>` is refused (auth-required);
 *  - `limit` is not honored for short or prefix queries — slice client-side;
 *  - words shaped like `key:value` and a leading `-` are relay
 *    instructions — strip them from what the user typed;
 *  - the observer token only makes sense on this relay: never send it to
 *    another NIP-50 relay, which would match it as literal words.
 */
import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { NDKRelaySet, NDKSubscriptionCacheUsage, type NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19, verifyEvent } from 'nostr-tools';
import { ndk } from '$lib/nostr';

export const SEARCH_RELAY = 'wss://search.brainstorm.world';
// The viewpoint the relay ranks through when the query names none. Its
// own key, so nothing about the person typing is sent.
export const HOUSE_OBSERVER = 'be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a';

/**
 * How every search is asked. Never from NDK's cache in the browser: it looks
 * events up by tag or author and ignores the search words, so it would answer
 * with whatever was loaded earlier.
 */
export const SEARCH_OPTIONS = {
	closeOnEose: true,
	groupable: false,
	cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
};

export interface NameResult {
	pubkey: string;
	name: string;
	picture: string | null;
	nip05: string | null;
}

const HEX64 = /^[0-9a-f]{64}$/i;
const ASK_MS = 4000;
const DOWN_MS = 30_000;
let downUntil = 0;

/** What was typed, made safe to put in a NIP-50 search string (rule 6). */
export function cleanQuery(raw: string): string {
	return String(raw ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/^@+/, '')
		.split(/\s+/)
		.filter((w) => w && !/^[a-z]+:\S/i.test(w) && !w.startsWith('-') && !/^["'*]+$/.test(w))
		.join(' ')
		.slice(0, 64)
		.trim();
}

/** The search string for this relay. Never send this form to any other relay (rule 7). */
export const withObserver = (q: string) => `${q} observer:${HOUSE_OBSERVER}`;

/** Per-relay search string: the observer token goes to Brainstorm only. */
export function searchFor(relayUrl: string, q: string): string {
	return relayUrl === SEARCH_RELAY ? withObserver(q) : q;
}

const clamp = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const plain = (v: unknown) =>
	typeof v === 'string' ? clamp(v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), 80) : '';

/** Kind 0 events to results: signature checked, one per key (the newest), relay order, capped. */
export function toResults(events: Array<Record<string, any>>, limit = 8): NameResult[] {
	const newest = new Map<string, Record<string, any>>();
	const order: string[] = [];
	for (const ev of events) {
		if (!ev || ev.kind !== 0 || typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey)) continue;
		try {
			if (!verifyEvent(ev as any)) continue;
		} catch {
			continue;
		}
		const pk = ev.pubkey.toLowerCase();
		const had = newest.get(pk);
		if (!had) order.push(pk);
		if (!had || (ev.created_at || 0) > (had.created_at || 0)) newest.set(pk, ev);
	}
	return order.slice(0, limit).map((pk) => {
		let c: Record<string, any> = {};
		try {
			const v = JSON.parse(newest.get(pk)!.content);
			if (v && typeof v === 'object') c = v;
		} catch {
			/* a profile with no readable content */
		}
		const picture = typeof c.picture === 'string' && /^https?:\/\/\S+$/i.test(c.picture) && c.picture.length <= 2048 ? c.picture : null;
		let fallback = `${pk.slice(0, 10)}…`;
		try {
			fallback = `${nip19.npubEncode(pk).slice(0, 10)}…`;
		} catch {
			/* keep the hex stub */
		}
		return {
			pubkey: pk,
			name: plain(c.display_name) || plain(c.displayName) || plain(c.name) || fallback,
			picture,
			nip05: typeof c.nip05 === 'string' ? clamp(c.nip05, 120) : null
		};
	});
}

export interface SearchNamesOptions {
	/** Called when the relay didn't answer, so an empty list isn't read as "nobody". */
	onFailed?: () => void;
	/** Ask even during the pause after a failure: someone pressed "Try again". */
	retry?: boolean;
}

/** People search. Returns [] on any failure, and backs off for 30 s after one. */
export async function searchNames(
	rawQuery: string,
	limit = 8,
	{ onFailed, retry = false }: SearchNamesOptions = {}
): Promise<NameResult[]> {
	const q = cleanQuery(rawQuery);
	if (!browser || q.length < 2) return [];
	const instance = get(ndk);
	if (!instance || (!retry && Date.now() < downUntil)) {
		onFailed?.();
		return [];
	}
	try {
		const relaySet = NDKRelaySet.fromRelayUrls([SEARCH_RELAY], instance, false);
		const { events, answered } = await new Promise<{ events: NDKEvent[]; answered: boolean }>((resolve) => {
			const got: NDKEvent[] = [];
			let answered = false;
			let done = false;
			const sub = instance.subscribe(
				{ kinds: [0], search: withObserver(q), limit },
				SEARCH_OPTIONS,
				relaySet
			);
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				try { sub.stop(); } catch { /* already closed */ }
				resolve({ events: got, answered });
			};
			const timer = setTimeout(finish, ASK_MS);
			sub.on('event', (e: NDKEvent) => got.push(e));
			sub.on('eose', () => { answered = true; finish(); });
		});
		downUntil = answered ? 0 : Date.now() + DOWN_MS;
		if (!answered) onFailed?.();
		return toResults(events.map((e) => e.rawEvent()), limit);
	} catch {
		downUntil = Date.now() + DOWN_MS;
		onFailed?.();
		return [];
	}
}
