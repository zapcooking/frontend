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
import { generateSecretKey, getPublicKey, finalizeEvent, getEventHash, verifyEvent, type VerifiedEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';

export const TWO_DAYS = 2 * 24 * 60 * 60;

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

const FALLBACK_DM_RELAYS = [
	'wss://nos.lol',
	'wss://relay.primal.net'
];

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
 * Build canonical NIP-17 kind:10050 `relay` tags from wss:// URLs.
 */
export function buildDMRelayTags(relays: string[]): string[][] {
	const seen = new Set<string>();
	const tags: string[][] = [];
	for (const raw of relays) {
		const trimmed = raw.trim();
		if (!trimmed.startsWith('wss://')) continue;
		const normalized = trimmed.replace(/\/+$/, '').toLowerCase();
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		tags.push(['relay', normalized]);
	}
	return tags;
}

/**
 * Fetch a user's preferred DM relays from their kind 10050 event.
 */
export async function getDMRelays(ndkInstance: NDK, pubkey: string): Promise<string[]> {
	try {
		const events = await ndkInstance.fetchEvents({
			kinds: [10050 as number],
			authors: [pubkey],
			limit: 1
		});
		if (events.size === 0) return [];

		const sorted = Array.from(events).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
		const event = sorted[0];
		return event.tags
			.filter((t) => t[0] === 'relay' && t[1]?.startsWith('wss://'))
			.map((t) => t[1].replace(/\/+$/, ''));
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
 * Publish the current user's NIP-17 DM relay list (kind 10050).
 */
export async function publishDMRelays(ndkInstance: NDK, relays: string[]): Promise<NDKEvent> {
	if (!ndkInstance.signer) {
		throw new Error('Sign in with a Nostr signer to publish DM relays.');
	}
	const tags = buildDMRelayTags(relays);
	if (tags.length === 0) {
		throw new Error('Add at least one valid wss:// DM relay.');
	}
	const event = new NDKEvent(ndkInstance);
	event.kind = 10050;
	event.content = '';
	event.tags = tags;
	await event.sign();
	await event.publish();
	return event;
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
 */
export async function getRecipientRelays(
	ndkInstance: NDK,
	pubkey: string
): Promise<string[]> {
	let relays = await getDMRelays(ndkInstance, pubkey);
	if (relays.length > 0) return relays;

	relays = await getReadRelays(ndkInstance, pubkey);
	if (relays.length > 0) return relays;

	return FALLBACK_DM_RELAYS;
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

/**
 * Create a kind 13 seal: encrypts the rumor with NIP-44, signed by the sender.
 * Uses the NDK signer (works with NIP-07, NIP-46, nsec).
 *
 * encrypt() falls back to NIP-04 when the signer refuses NIP-44. A seal made
 * that way can't be opened and nobody gets an error, so it must never be sent.
 */
async function createSeal(
	rumor: Record<string, unknown>,
	recipientPubkey: string
): Promise<NDKEvent> {
	const ndkInstance = get(ndk);

	// Encrypt the rumor JSON to the recipient using the sender's key
	const sealed = await encrypt(recipientPubkey, JSON.stringify(rumor), 'nip44').catch((e) => {
		console.warn('[NIP-17] Could not encrypt the seal:', e);
		return null;
	});
	if (sealed?.method !== 'nip44') throw new Error(PRIVATE_FORMAT_FAILED);

	const sealEvent = new NDKEvent(ndkInstance);
	sealEvent.kind = 13;
	sealEvent.content = sealed.ciphertext;
	sealEvent.created_at = randomTimestamp();
	sealEvent.tags = []; // Seal MUST have empty tags per NIP-59

	await sealEvent.sign();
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
 * Sends a gift wrap to the recipient AND a self-copy to the sender's relays
 * so sent messages appear on the sender's other clients.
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

	// 1. Create the rumor (kind 14, unsigned)
	const rumor = createRumor(senderPubkey, recipientPubkey, content, extraTags);

	// 2. Seal + gift wrap for recipient
	const seal = await createSeal(rumor, recipientPubkey);
	const giftWrap = createGiftWrap(seal, recipientPubkey);

	// 3. Resolve relay targets for recipient
	const recipientRelays = await getRecipientRelays(ndkInstance, recipientPubkey);

	// 4. Publish gift wrap to recipient's relays
	const ndkEvent = new NDKEvent(ndkInstance, giftWrap as any);
	const relaySet = NDKRelaySet.fromRelayUrls(recipientRelays, ndkInstance, true);
	await ndkEvent.publish(relaySet);

	// 5. Self-copy: seal + gift wrap targeting the sender's own pubkey
	try {
		const selfSeal = await createSeal(rumor, senderPubkey);
		const selfGiftWrap = createGiftWrap(selfSeal, senderPubkey);
		const senderRelays = await getRecipientRelays(ndkInstance, senderPubkey);
		const selfNdkEvent = new NDKEvent(ndkInstance, selfGiftWrap as any);
		const selfRelaySet = NDKRelaySet.fromRelayUrls(senderRelays, ndkInstance, true);
		await selfNdkEvent.publish(selfRelaySet);
	} catch (e) {
		console.warn('[NIP-17] Failed to publish self-copy (non-fatal):', e);
	}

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
 * Decrypts gift wrap → verifies inner seal signature → decrypts rumor, with impersonation check.
 */
export async function unwrapGiftWrap(event: NDKEvent): Promise<DecryptedMessage | null> {
	// Check unwrap cache first — avoids 2 decrypt calls per cached hit
	if (unwrapCache.has(event.id)) {
		return unwrapCache.get(event.id) ?? null;
	}

	try {
		// Step 1: Decrypt the gift wrap to get the seal
		const sealJSON = await decrypt(event.pubkey, event.content, 'nip44');
		const seal = JSON.parse(sealJSON);

		if (seal.kind !== 13) {
			console.warn('[NIP-17] Unexpected kind inside gift wrap:', seal.kind);
			unwrapCache.set(event.id, null);
			return null;
		}

		// Step 1b: Cryptographically verify the kind 13 seal signature (NIP-59)
		if (!verifyEvent(seal)) {
			console.warn('[NIP-17] Invalid seal signature — rejecting forged gift wrap:', event.id);
			unwrapCache.set(event.id, null);
			return null;
		}

		// Step 2: Decrypt the seal to get the rumor
		const rumorJSON = await decrypt(seal.pubkey, seal.content, 'nip44');
		const rumor = JSON.parse(rumorJSON);

		// Step 3: Verify the rumor pubkey matches the verified seal pubkey (anti-impersonation)
		if (rumor.pubkey !== seal.pubkey) {
			console.warn('[NIP-17] Pubkey mismatch: seal.pubkey !== rumor.pubkey');
			unwrapCache.set(event.id, null);
			return null;
		}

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
		unwrapCache.set(event.id, null); // Cache failures too to avoid retrying
		return null;
	}
}

function buildIncomingDMRelaySet(ndkInstance: NDK, extraRelays?: string[]): NDKRelaySet | undefined {
	if (!extraRelays || extraRelays.length === 0) return undefined;
	const urls = new Set<string>();
	for (const r of extraRelays) {
		if (r && r.startsWith('wss://')) urls.add(r);
	}
	if (ndkInstance.pool?.relays) {
		for (const relay of ndkInstance.pool.relays.values()) {
			if (relay?.url?.startsWith('wss://')) urls.add(relay.url);
		}
	}
	if (urls.size === 0) return undefined;
	return NDKRelaySet.fromRelayUrls(Array.from(urls), ndkInstance, true);
}

// ═══════════════════════════════════════════════════════════════
// SUBSCRIPTION
// ═══════════════════════════════════════════════════════════════

/**
 * Subscribe to incoming kind 1059 gift wrap events for the current user.
 * Honors NIP-59 randomized timestamps (up to TWO_DAYS backdated) and includes
 * the user's kind:10050 DM relays when provided.
 */
export function subscribeToGiftWraps(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage: (message: DecryptedMessage, giftWrapId: string) => void,
	options?: { relayUrls?: string[]; since?: number }
): { stop: () => void } {
	const seenIds = new Set<string>();
	// NIP-59 randomizes gift wrap created_at up to 2 days in the past, so live
	// subscriptions must look back TWO_DAYS (and not unboundedly into all history).
	const liveSince = options?.since ?? now() - TWO_DAYS;
	const relaySet = buildIncomingDMRelaySet(ndkInstance, options?.relayUrls);

	const sub = ndkInstance.subscribe(
		{ kinds: [1059 as number], '#p': [userPubkey], since: liveSince },
		{ closeOnEose: false },
		relaySet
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

/**
 * Fetch historical gift wraps for the current user across their kind:10050 DM
 * relays and connected pool. Applies the NIP-59 TWO_DAYS jitter buffer to `since`
 * so messages whose outer wrapper timestamp was randomized backwards aren't dropped.
 */
export async function fetchHistoricalMessages(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage?: (message: DecryptedMessage) => void,
	since?: number,
	relayUrls?: string[]
): Promise<DecryptedMessage[]> {
	// Default 7 days of messages + 2-day NIP-59 jitter margin
	const requestedSince = since ?? now() - 7 * 24 * 60 * 60;
	const sinceTimestamp = Math.max(0, requestedSince - TWO_DAYS);
	const relaySet = buildIncomingDMRelaySet(ndkInstance, relayUrls);

	let events: Set<NDKEvent>;
	try {
		events = await Promise.race([
			ndkInstance.fetchEvents(
				{
					kinds: [1059 as number],
					'#p': [userPubkey],
					since: sinceTimestamp
				},
				undefined,
				relaySet
			),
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

	const { ciphertext } = await encrypt(recipientPubkey, content, 'nip04');

	const event = new NDKEvent(ndkInstance);
	event.kind = 4;
	event.content = ciphertext;
	event.tags = [['p', recipientPubkey]];

	await event.sign();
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
export async function decryptNip04Event(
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
