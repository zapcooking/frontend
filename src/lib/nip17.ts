/**
 * NIP-17 Private Direct Messages
 *
 * Implements the three-layer encryption model:
 * 1. Kind 14 (Rumor) - unsigned chat message
 * 2. Kind 13 (Seal) - encrypts the rumor with NIP-44, signed by sender
 * 3. Kind 1059 (Gift Wrap) - encrypts the seal with NIP-44, signed by ephemeral key
 *
 * Uses NIP-44 encryption (via encryptionService) and NIP-59 gift wrapping.
 * DM relay preferences use kind 10050 per NIP-17 spec.
 */

import { get } from 'svelte/store';
import { ndk, userPublickey } from '$lib/nostr';
import { encrypt, decrypt, getBestEncryptionMethod } from '$lib/encryptionService';
import { getAuthManager } from '$lib/authManager';
import { chooseDmRelays, sameRelay } from '$lib/dmRelays';
import { ownCopiesDone, saveOwnCopy } from '$lib/ownCopy';
import { InboxRelay } from '$lib/inboxClient';
import { inboxLogin } from '$lib/inboxLogin';
import { generateSecretKey, getPublicKey, finalizeEvent, getEventHash, verifyEvent, type Event, type VerifiedEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import { isSpamPubkey } from '$lib/blockedAccounts';
import { assertStillSignedInAs, isOutOfDate, whenNotOutOfDate } from '$lib/otherTabAccount';

const TWO_DAYS = 2 * 24 * 60 * 60;

// ═══════════════════════════════════════════════════════════════
// UNWRAP CACHE
// ═══════════════════════════════════════════════════════════════

/**
 * Cache unwrapped gift wraps by event ID.
 * Each gift wrap needs 2 decrypt calls; caching avoids repeating them
 * when the same event arrives from multiple relays or on re-mount.
 */
const unwrapCache = new Map<string, DecryptedMessage | null>();
const UNWRAP_CACHE_MAX = 500;

/** Clear unwrap cache (call on logout). */
export function clearUnwrapCache(): void {
  unwrapCache.clear();
}

function now(): number {
	return Math.round(Date.now() / 1000);
}

function randomTimestamp(): number {
	return Math.round(now() - Math.random() * TWO_DAYS);
}

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface DecryptedMessage {
	id: string;
	sender: string;
	content: string;
	tags: string[][];
	created_at: number;
	protocol: 'nip17' | 'nip04';
}

// ═══════════════════════════════════════════════════════════════
// SIGNER COMPATIBILITY
// ═══════════════════════════════════════════════════════════════

/**
 * getBestEncryptionMethod() says 'nip44' for any signer, even an extension that
 * only offers NIP-04, so ask the extension itself.
 */
function isExtensionWithoutNip44(): boolean {
	if (getAuthManager()?.getState().authMethod !== 'nip07') return false;
	return typeof (window as any).nostr?.nip44?.encrypt !== 'function';
}

/**
 * Check if the current signer supports NIP-17 messaging (requires NIP-44).
 * A remote signer can't be checked ahead of time, so it counts as supported and
 * createSeal stops the send if it turns out not to be.
 */
export function isNip17Supported(): { supported: boolean; reason?: string } {
	const best = getBestEncryptionMethod();
	const method = best === 'nip44' && isExtensionWithoutNip44() ? 'nip04' : best;
	if (method === 'nip44') {
		return { supported: true };
	}
	if (method === 'nip04') {
		return {
			supported: false,
			reason:
				'Your login method only supports older encryption. Private messages require NIP-44 support. Please use a private key (nsec) or an updated browser extension.'
		};
	}
	return {
		supported: false,
		reason: 'Please log in to use private messages.'
	};
}

// ═══════════════════════════════════════════════════════════════
// RELAY DISCOVERY
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch a user's preferred DM relays from their kind 10050 event.
 */
async function getDMRelays(ndkInstance: NDK, pubkey: string): Promise<string[]> {
	try {
		const events = await ndkInstance.fetchEvents({
			kinds: [10050 as number],
			authors: [pubkey],
			limit: 1
		});
		if (events.size === 0) return [];

		// Relays can disagree about the list, so take the newest answer.
		const event = Array.from(events).reduce((a, b) =>
			(b.created_at ?? 0) > (a.created_at ?? 0) ? b : a
		);
		return event.tags.filter((t) => t[0] === 'relay' && t[1]).map((t) => t[1]);
	} catch (e) {
		console.error('[NIP-17] Error fetching DM relays for', pubkey, e);
		return [];
	}
}

/**
 * Whether this person has set up a NIP-17 inbox: a kind 10050 event with at
 * least one usable relay. False when the lookup fails too. Don't use
 * getRecipientRelays for this: it falls back to other relays.
 */
export async function hasDMInbox(ndkInstance: NDK, pubkey: string): Promise<boolean> {
	const relays = await getDMRelays(ndkInstance, pubkey);
	return relays.some((url) => /^wss?:\/\/./i.test(url.trim()));
}

/**
 * Fetch a user's read relays from their kind 10002 event (NIP-65 fallback).
 */
async function getReadRelays(ndkInstance: NDK, pubkey: string): Promise<string[]> {
	try {
		const events = await ndkInstance.fetchEvents({
			kinds: [10002 as number],
			authors: [pubkey],
			limit: 1
		});
		if (events.size === 0) return [];

		const event = Array.from(events)[0];
		return event.tags
			.filter((t) => t[0] === 'r' && t[1] && (!t[2] || t[2] === 'read'))
			.map((t) => t[1]);
	} catch (e) {
		console.error('[NIP-17] Error fetching read relays for', pubkey, e);
		return [];
	}
}

/**
 * Get the best relays to deliver a message to a user.
 * Priority: kind 10050 DM relays > kind 10002 read relays > fallback relays.
 * Inbox relays that can't deliver don't count: see $lib/dmRelays.
 */
export async function getRecipientRelays(
	ndkInstance: NDK,
	pubkey: string
): Promise<string[]> {
	return chooseDmRelays(await getDMRelays(ndkInstance, pubkey), () =>
		getReadRelays(ndkInstance, pubkey)
	);
}

// ═══════════════════════════════════════════════════════════════
// MESSAGE CREATION PIPELINE
// ═══════════════════════════════════════════════════════════════

/**
 * Create a kind 14 chat message rumor (unsigned, with computed id).
 */
function createRumor(
	senderPubkey: string,
	recipientPubkey: string,
	content: string,
	extraTags?: string[][]
): Record<string, unknown> {
	const rumor: Record<string, unknown> = {
		kind: 14,
		pubkey: senderPubkey,
		created_at: now(),
		tags: [['p', recipientPubkey], ...(extraTags || [])],
		content
	};
	rumor.id = getEventHash(rumor as any);
	return rumor;
}

/** Shown to the sender when their login can't make a NIP-17 message. */
export const PRIVATE_FORMAT_FAILED =
	"Your message wasn't sent because your login couldn't encrypt it in the private format. " +
	'Try again, or switch to 04 to send it in the older, less private format.';

/** Shown when the account changed while a message was being encrypted or signed. */
export const ACCOUNT_CHANGED =
	"Your message wasn't sent because the signed-in account changed. " +
	'Copy your message, then reload the page.';

/** Shown when the login never answered a request to encrypt or sign. */
export const LOGIN_SILENT =
	"Your message wasn't sent because your login didn't answer. " +
	'Check your extension or signer app, then try again.';

/** Shown when the recipient's relays couldn't be looked up. */
export const LOOKUP_SILENT =
	"Your message wasn't sent because we couldn't look up where to deliver it. " +
	'Check your connection, then try again.';

/** For someone to find the request and approve it. Same as in $lib/signAs. */
const ANSWER_MS = 60_000;
const LOOKUP_MS = 20_000;
/** A new message waits this long for the copy of the one before it. */
const COPY_HEAD_START_MS = 5_000;

/** `work`, or an error saying `message` after `ms`. A later answer is dropped. */
function within<T>(ms: number, message: string, work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		work,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), ms);
		})
	]).finally(() => clearTimeout(timer));
}

/** Nothing goes out unless this tab is still signed in as the one who wrote it. */
function assertSender(sender: string): void {
	try {
		assertStillSignedInAs(sender);
		if (get(userPublickey) === sender) return;
	} catch {
		// Said below, in words for the person sending.
	}
	throw new Error(ACCOUNT_CHANGED);
}

/**
 * Sign as `sender`. The account is checked before asking the signer. The result
 * is checked too: an extension can switch accounts without this app knowing, and
 * then its signature isn't the sender's.
 */
async function signAsSender(event: NDKEvent, sender: string): Promise<void> {
	assertSender(sender);
	await within(ANSWER_MS, LOGIN_SILENT, event.sign());
	assertSender(sender);
	// A plain copy: verifyEvent trusts an object that says it was checked before.
	const signed = JSON.parse(JSON.stringify(event.rawEvent())) as Event;
	if (signed.pubkey !== sender || !verifyEvent(signed)) throw new Error(ACCOUNT_CHANGED);
}

/**
 * Create a kind 13 seal: encrypts the rumor with NIP-44, signed by the sender.
 * Uses the NDK signer (works with NIP-07, NIP-46, nsec).
 *
 * Only NIP-44 will do. A seal made with NIP-04 can't be opened and nobody gets
 * an error, so it must never be sent, and there's no reason to ask for one.
 */
async function createSeal(
	rumor: Record<string, unknown>,
	recipientPubkey: string
): Promise<NDKEvent> {
	const ndkInstance = get(ndk);
	const sender = rumor.pubkey as string;
	assertSender(sender);

	// Encrypt the rumor JSON to the recipient using the sender's key
	let silent: Error | null = null;
	const sealed = await within(
		ANSWER_MS,
		LOGIN_SILENT,
		// A little longer than ours, so that silence isn't reported as a refusal.
		encrypt(recipientPubkey, JSON.stringify(rumor), 'nip44', {
			onlyNip44: true,
			remoteMs: ANSWER_MS + 1_000
		})
	).catch((e) => {
		console.warn('[NIP-17] Could not encrypt the seal:', e);
		if (e?.message === LOGIN_SILENT) silent = e;
		return null;
	});
	assertSender(sender);
	if (silent) throw silent;
	if (sealed?.method !== 'nip44') throw new Error(PRIVATE_FORMAT_FAILED);

	const sealEvent = new NDKEvent(ndkInstance);
	sealEvent.kind = 13;
	sealEvent.content = sealed.ciphertext;
	sealEvent.created_at = randomTimestamp();
	sealEvent.tags = []; // Seal MUST have empty tags per NIP-59

	await signAsSender(sealEvent, sender);
	return sealEvent;
}

/**
 * Create a kind 1059 gift wrap: encrypts the seal with NIP-44 using an ephemeral key.
 * Does not require the user's signer — uses a locally generated throwaway keypair.
 */
function createGiftWrap(
	sealEvent: NDKEvent,
	recipientPubkey: string
): VerifiedEvent {
	const randomKey = generateSecretKey();
	const conversationKey = nip44.v2.utils.getConversationKey(randomKey, recipientPubkey);

	const sealJSON = JSON.stringify(sealEvent.rawEvent());
	const encryptedSeal = nip44.v2.encrypt(sealJSON, conversationKey);

	return finalizeEvent(
		{
			kind: 1059,
			content: encryptedSeal,
			created_at: randomTimestamp(),
			tags: [['p', recipientPubkey]]
		},
		randomKey
	);
}

// ═══════════════════════════════════════════════════════════════
// SEND
// ═══════════════════════════════════════════════════════════════

/**
 * Full send pipeline: create rumor → seal → gift wrap → publish.
 * Resolves once the message is delivered. The sender's own copy, which shows it
 * on their other devices and after a reload, is made after that: see $lib/ownCopy.
 */
export async function sendDirectMessage(
	recipientPubkey: string,
	content: string,
	extraTags?: string[][]
): Promise<DecryptedMessage> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');
	if (!content.trim()) throw new Error('Message cannot be empty');

	const { supported, reason } = isNip17Supported();
	if (!supported) throw new Error(reason || 'NIP-17 not supported');

	await ownCopiesDone(COPY_HEAD_START_MS);

	// 1. Create the rumor (kind 14, unsigned)
	const rumor = createRumor(senderPubkey, recipientPubkey, content, extraTags);

	// 2. Seal + gift wrap for recipient
	const seal = await createSeal(rumor, recipientPubkey);
	const giftWrap = createGiftWrap(seal, recipientPubkey);

	// 3. Resolve relay targets for recipient
	const recipientRelays = await within(
		LOOKUP_MS,
		LOOKUP_SILENT,
		getRecipientRelays(ndkInstance, recipientPubkey)
	);

	// 4. Publish gift wrap to recipient's relays
	assertSender(senderPubkey);
	const ndkEvent = new NDKEvent(ndkInstance, giftWrap as any);
	const relaySet = NDKRelaySet.fromRelayUrls(recipientRelays, ndkInstance, true);
	await ndkEvent.publish(relaySet);

	// 5. Self-copy: seal + gift wrap targeting the sender's own pubkey. Not waited for.
	let selfGiftWrap: VerifiedEvent | null = null;
	void saveOwnCopy(rumor.id as string, senderPubkey, async () => {
		// Kept for the next try, so the signer isn't asked twice for the same thing.
		selfGiftWrap ??= createGiftWrap(await createSeal(rumor, senderPubkey), senderPubkey);
		const senderRelays = await within(
			LOOKUP_MS,
			"Looking up the sender's relays timed out",
			getRecipientRelays(ndkInstance, senderPubkey)
		);
		assertSender(senderPubkey);
		const selfNdkEvent = new NDKEvent(ndkInstance, selfGiftWrap as any);
		const selfRelaySet = NDKRelaySet.fromRelayUrls(senderRelays, ndkInstance, true);
		await selfNdkEvent.publish(selfRelaySet);
	});

	// Return the decrypted message for immediate local UI update
	return {
		id: rumor.id as string,
		sender: senderPubkey,
		content,
		tags: rumor.tags as string[][],
		created_at: rumor.created_at as number,
		protocol: 'nip17'
	};
}

// ═══════════════════════════════════════════════════════════════
// RECEIVE / UNWRAP
// ═══════════════════════════════════════════════════════════════

/**
 * Unwrap a received kind 1059 gift wrap event.
 * Decrypts gift wrap → seal → rumor, with impersonation check.
 */
export function unwrapGiftWrap(event: NDKEvent): Promise<DecryptedMessage | null> {
	// Check unwrap cache first — avoids 2 decrypt calls per cached hit
	if (unwrapCache.has(event.id)) {
		return Promise.resolve(unwrapCache.get(event.id) ?? null);
	}
	// The same event can arrive from another relay while this one is being opened.
	let opening = unwrapping.get(event.id);
	if (!opening) {
		opening = onceNotOutOfDate(() => openGiftWrap(event)).finally(() =>
			unwrapping.delete(event.id)
		);
		unwrapping.set(event.id, opening);
	}
	return opening;
}

const unwrapping = new Map<string, Promise<DecryptedMessage | null>>();

/**
 * Open a message, or wait to while this tab is stopped: another tab signed in to
 * a different account, so the signer can't open it. Relays don't send it again.
 * Null if someone else signs in here, because it isn't theirs.
 */
async function onceNotOutOfDate(
	open: () => Promise<DecryptedMessage | null>
): Promise<DecryptedMessage | null> {
	while (await whenNotOutOfDate()) {
		const message = await open();
		if (message || !isOutOfDate()) return message;
	}
	return null;
}

async function openGiftWrap(event: NDKEvent): Promise<DecryptedMessage | null> {
	try {
		// Step 1: Decrypt the gift wrap to get the seal
		const sealJSON = await decrypt(event.pubkey, event.content, 'nip44');
		const seal = JSON.parse(sealJSON);

		if (seal.kind !== 13) {
			console.warn('[NIP-17] Unexpected kind inside gift wrap:', seal.kind);
			return null;
		}

		// Step 2: Decrypt the seal to get the rumor
		const rumorJSON = await decrypt(seal.pubkey, seal.content, 'nip44');
		const rumor = JSON.parse(rumorJSON);

		// Step 3: Verify the rumor pubkey matches the seal pubkey (anti-impersonation)
		if (rumor.pubkey !== seal.pubkey) {
			console.warn('[NIP-17] Pubkey mismatch: seal.pubkey !== rumor.pubkey');
			return null;
		}

		if (isSpamPubkey(rumor.pubkey)) return null;

		const message: DecryptedMessage = {
			id: rumor.id || event.id,
			sender: rumor.pubkey,
			content: rumor.content || '',
			tags: rumor.tags || [],
			created_at: rumor.created_at || event.created_at || now(),
			protocol: 'nip17'
		};

		// Cache to avoid re-decrypting the same gift wrap
		if (unwrapCache.size >= UNWRAP_CACHE_MAX) {
			const keys = Array.from(unwrapCache.keys());
			for (let i = 0; i < keys.length / 2; i++) unwrapCache.delete(keys[i]);
		}
		unwrapCache.set(event.id, message);
		return message;
	} catch (e) {
		console.error('[NIP-17] Failed to unwrap gift wrap:', (e as Error)?.message || e);
		// Cache failures too to avoid retrying, but not one from being stopped.
		if (!isOutOfDate()) unwrapCache.set(event.id, null);
		return null;
	}
}

// ═══════════════════════════════════════════════════════════════
// SUBSCRIPTION
// ═══════════════════════════════════════════════════════════════

/**
 * Subscribe to incoming kind 1059 gift wrap events for the current user.
 * Calls onMessage for each successfully decrypted message.
 */
export function subscribeToGiftWraps(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage: (message: DecryptedMessage, giftWrapId: string) => void
): { stop: () => void } {
	const seenIds = new Set<string>();

	const sub = ndkInstance.subscribe(
		{ kinds: [1059 as number], '#p': [userPubkey] },
		{ closeOnEose: false }
	);

	sub.on('event', async (event: NDKEvent) => {
		// Deduplicate (same gift wrap from multiple relays)
		if (seenIds.has(event.id)) return;
		seenIds.add(event.id);

		const message = await unwrapGiftWrap(event);
		if (message) {
			onMessage(message, event.id);
		}
	});

	return {
		stop: () => {
			sub.stop();
			seenIds.clear();
		}
	};
}

/** More inbox relays than this is almost certainly a mistake in the list. */
const MAX_INBOX_RELAYS = 5;
/** Older ones than this many per relay aren't loaded. */
const INBOX_HISTORY = 500;

/**
 * Stored and new gift wraps from the relays in the user's own inbox list (kind
 * 10050), logging in where a relay asks. The subscription above covers only the
 * app's relays, which usually don't include those.
 */
export function watchOwnInboxes(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage: (message: DecryptedMessage) => void
): { stop: () => void; add: (url: string) => void } {
	const relays: InboxRelay[] = [];
	let stopped = false;
	const seenIds = new Set<string>();

	// Opened one at a time, and the rest are dropped on stop: each takes two signer
	// calls, and everything else that needs decrypting waits in the same line.
	const waiting: Event[] = [];
	let opening = false;
	async function openWaiting() {
		if (opening) return;
		opening = true;
		while (!stopped && waiting.length > 0) {
			// The newest first, so a new message doesn't wait behind months of old ones.
			const next = waiting.reduce((a, b, i) => (b.created_at > waiting[a].created_at ? i : a), 0);
			const [raw] = waiting.splice(next, 1);
			if (seenIds.has(raw.id) || !verifyEvent(raw)) continue;
			seenIds.add(raw.id);
			const message = await unwrapGiftWrap(new NDKEvent(ndkInstance, raw)).catch(() => null);
			if (message && !stopped) onMessage(message);
		}
		opening = false;
	}

	function add(url: string) {
		if (stopped || relays.some((r) => sameRelay(r.url, url))) return;
		const relay = new InboxRelay(url, inboxLogin(userPubkey));
		relays.push(relay);
		relay.watch(
			{ kinds: [1059], '#p': [userPubkey], limit: INBOX_HISTORY },
			(raw) => {
				if (raw.kind !== 1059 || seenIds.has(raw.id)) return;
				waiting.push(raw);
				void openWaiting();
			},
			(reason) => console.warn(`[NIP-17] ${relay.url} won't show messages:`, reason)
		);
	}

	void getDMRelays(ndkInstance, userPubkey).then((urls) => {
		if (stopped) return;
		const usable = [...new Set(urls.map((u) => u.trim().replace(/\/+$/, '')))].filter((u) =>
			/^wss:\/\/./i.test(u)
		);
		usable.slice(0, MAX_INBOX_RELAYS).forEach(add);
	});

	return {
		add,
		stop: () => {
			stopped = true;
			relays.forEach((relay) => relay.close());
			seenIds.clear();
		}
	};
}

/**
 * Fetch historical gift wraps for the current user.
 * Calls onMessage for each successfully decrypted message as it's processed.
 * Has a timeout to prevent hanging on unresponsive relays.
 */
export async function fetchHistoricalMessages(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage?: (message: DecryptedMessage) => void,
	since?: number
): Promise<DecryptedMessage[]> {
	const sinceTimestamp = since || now() - 3 * 24 * 60 * 60; // Default: 3 days

	let events: Set<NDKEvent>;
	try {
		events = await Promise.race([
			ndkInstance.fetchEvents({
				kinds: [1059 as number],
				'#p': [userPubkey],
				since: sinceTimestamp
			}),
			new Promise<Set<NDKEvent>>((_, reject) =>
				setTimeout(() => reject(new Error('Fetch timeout')), 10000)
			)
		]);
	} catch (e) {
		console.warn('[NIP-17] Historical fetch timed out or failed:', e);
		return [];
	}

	const messages: DecryptedMessage[] = [];
	const seenRumorIds = new Set<string>();
	const eventArray = Array.from(events);

	// Decrypt sequentially — each unwrap needs 2 signer calls, and browser signers
	// (Nostash, nos2x) can only handle one request at a time. The decrypt queue in
	// encryptionService serializes signer calls, but processing one event at a time
	// here keeps memory pressure low and gives the UI time to breathe.
	for (const event of eventArray) {
		// The next account's signer can't open these, and may ask about each.
		if (get(userPublickey) !== userPubkey) break;
		try {
			const message = await unwrapGiftWrap(event);
			if (message && !seenRumorIds.has(message.id)) {
				seenRumorIds.add(message.id);
				messages.push(message);
				if (onMessage) {
					onMessage(message);
				}
			}
		} catch {
			// Individual failures don't stop the rest
		}
	}

	return messages.sort((a, b) => a.created_at - b.created_at);
}

// ═══════════════════════════════════════════════════════════════
// NIP-04 SUPPORT
// ═══════════════════════════════════════════════════════════════

/**
 * Send a NIP-04 (kind 4) direct message.
 * Creates a kind 4 event with NIP-04 encrypted content, signs and publishes.
 */
export async function sendNip04DirectMessage(
	recipientPubkey: string,
	content: string
): Promise<DecryptedMessage> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');
	if (!content.trim()) throw new Error('Message cannot be empty');

	await ownCopiesDone(COPY_HEAD_START_MS);
	assertSender(senderPubkey);
	const { ciphertext } = await within(
		ANSWER_MS,
		LOGIN_SILENT,
		encrypt(recipientPubkey, content, 'nip04')
	);

	const event = new NDKEvent(ndkInstance);
	event.kind = 4;
	event.content = ciphertext;
	event.tags = [['p', recipientPubkey]];

	await signAsSender(event, senderPubkey);
	await event.publish();

	return {
		id: event.id,
		sender: senderPubkey,
		content,
		tags: [['p', recipientPubkey]],
		created_at: event.created_at || now(),
		protocol: 'nip04'
	};
}

/**
 * Decrypt a received NIP-04 (kind 4) event.
 */
export function decryptNip04Event(
	event: NDKEvent,
	currentUserPubkey: string
): Promise<DecryptedMessage | null> {
	return onceNotOutOfDate(() => openNip04Event(event, currentUserPubkey));
}

async function openNip04Event(
	event: NDKEvent,
	currentUserPubkey: string
): Promise<DecryptedMessage | null> {
	try {
		// Determine the other party for decryption
		const isSentByMe = event.pubkey === currentUserPubkey;
		const pTag = event.tags.find((t) => t[0] === 'p');
		const otherPubkey = isSentByMe ? pTag?.[1] : event.pubkey;

		if (!otherPubkey) {
			console.warn('[NIP-04] No counterparty pubkey found');
			return null;
		}

		const plaintext = await decrypt(otherPubkey, event.content, 'nip04');

		return {
			id: event.id,
			sender: event.pubkey,
			content: plaintext,
			tags: event.tags.map((t) => [...t]),
			created_at: event.created_at || now(),
			protocol: 'nip04'
		};
	} catch (e) {
		console.error('[NIP-04] Failed to decrypt:', (e as Error)?.message || e);
		return null;
	}
}
