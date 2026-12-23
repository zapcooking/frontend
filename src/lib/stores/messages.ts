/**
 * Message Store — NIP-17 conversation state management.
 *
 * Stores decrypted messages in memory only (never persisted).
 * Groups messages by conversation partner, tracks unread counts,
 * and provides derived stores for the UI.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import type NDK from '@nostr-dev-kit/ndk';
import { userPublickey } from '$lib/nostr';
import type { DecryptedMessage } from '$lib/nip17';
import {
	subscribeToGiftWraps,
	fetchHistoricalMessages,
	watchOwnInboxes,
	decryptNip04Event
} from '$lib/nip17';
import { hasEncryptionSupport, getBestEncryptionMethod } from '$lib/encryptionService';

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface ChatMessage {
	id: string;
	sender: string;
	content: string;
	tags: string[][];
	created_at: number;
	protocol: 'nip17' | 'nip04';
}

export interface Conversation {
	pubkey: string;
	messages: ChatMessage[];
	lastMessageAt: number;
	unreadCount: number;
}

// ═══════════════════════════════════════════════════════════════
// STORE
// ═══════════════════════════════════════════════════════════════

const conversations = writable<Map<string, Conversation>>(new Map());

// Track seen message IDs for deduplication (capped to prevent unbounded memory growth)
const seenMessageIds = new Set<string>();
const SEEN_IDS_MAX = 10_000;

function trackSeenId(id: string): boolean {
	if (seenMessageIds.has(id)) return false;
	if (seenMessageIds.size >= SEEN_IDS_MAX) {
		// Prune oldest half
		const ids = Array.from(seenMessageIds);
		for (let i = 0; i < ids.length / 2; i++) {
			seenMessageIds.delete(ids[i]);
		}
	}
	seenMessageIds.add(id);
	return true;
}

// Track which conversation is currently open (for unread management)
const activeConversationPubkey = writable<string | null>(null);

// Track initialization state
export const messagesLoading = writable(false);
export const messagesInitialized = writable(false);

// ═══════════════════════════════════════════════════════════════
// DERIVED STORES
// ═══════════════════════════════════════════════════════════════

/** Sorted conversation list (newest first). */
export const sortedConversations = derived(conversations, ($convos) => {
	return Array.from($convos.values()).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
});

/** Total unread message count across all conversations. */
export const totalUnreadCount = derived(conversations, ($convos) => {
	let total = 0;
	for (const convo of $convos.values()) {
		total += convo.unreadCount;
	}
	return total;
});

/** Get a specific conversation reactively. */
export function getConversation(partnerPubkey: string) {
	return derived(conversations, ($convos) => $convos.get(partnerPubkey) || null);
}

// ═══════════════════════════════════════════════════════════════
// ACTIONS
// ═══════════════════════════════════════════════════════════════

/**
 * Add a decrypted message to the correct conversation.
 * Handles deduplication and unread count management.
 */
export function addMessage(message: DecryptedMessage, currentUserPubkey: string) {
	if (currentUserPubkey !== account) return;
	if (!trackSeenId(message.id)) return;

	// Determine the conversation partner
	const partnerPubkey =
		message.sender === currentUserPubkey
			? getRecipientFromTags(message.tags) || message.sender
			: message.sender;

	if (!partnerPubkey) return;

	const chatMessage: ChatMessage = {
		id: message.id,
		sender: message.sender,
		content: message.content,
		tags: message.tags,
		created_at: message.created_at,
		protocol: message.protocol
	};

	const currentActive = get(activeConversationPubkey);
	const isActiveConvo = currentActive === partnerPubkey;
	const isSentByMe = message.sender === currentUserPubkey;

	conversations.update(($convos) => {
		const existing = $convos.get(partnerPubkey);

		if (existing) {
			// Check for duplicate within conversation
			if (existing.messages.some((m) => m.id === message.id)) {
				return $convos;
			}

			existing.messages.push(chatMessage);
			existing.messages.sort((a, b) => a.created_at - b.created_at);
			existing.lastMessageAt = Math.max(existing.lastMessageAt, message.created_at);

			// Only increment unread if: not sent by me AND conversation is not active
			if (!isSentByMe && !isActiveConvo) {
				existing.unreadCount++;
			}
		} else {
			$convos.set(partnerPubkey, {
				pubkey: partnerPubkey,
				messages: [chatMessage],
				lastMessageAt: message.created_at,
				unreadCount: !isSentByMe && !isActiveConvo ? 1 : 0
			});
		}

		return new Map($convos);
	});
}

/**
 * Add multiple messages at once (used for historical message loading).
 * Batches into a single store update to avoid N re-renders.
 */
export function addMessages(messages: DecryptedMessage[], currentUserPubkey: string) {
	if (currentUserPubkey !== account) return;
	// Filter to only new messages first
	const newMessages = messages.filter((msg) => trackSeenId(msg.id));

	if (newMessages.length === 0) return;

	// Single store update for all messages
	conversations.update(($convos) => {
		for (const msg of newMessages) {
			const partnerPubkey =
				msg.sender === currentUserPubkey
					? getRecipientFromTags(msg.tags) || msg.sender
					: msg.sender;

			if (!partnerPubkey) continue;

			const chatMessage: ChatMessage = {
				id: msg.id,
				sender: msg.sender,
				content: msg.content,
				tags: msg.tags,
				created_at: msg.created_at,
				protocol: msg.protocol
			};

			const existing = $convos.get(partnerPubkey);
			if (existing) {
				if (!existing.messages.some((m) => m.id === chatMessage.id)) {
					existing.messages.push(chatMessage);
				}
				existing.lastMessageAt = Math.max(existing.lastMessageAt, msg.created_at);
			} else {
				$convos.set(partnerPubkey, {
					pubkey: partnerPubkey,
					messages: [chatMessage],
					lastMessageAt: msg.created_at,
					unreadCount: 0
				});
			}
		}

		// Sort all conversations' messages
		for (const convo of $convos.values()) {
			convo.messages.sort((a, b) => a.created_at - b.created_at);
		}

		return new Map($convos);
	});
}

/** Mark a conversation as read. */
export function markConversationAsRead(partnerPubkey: string) {
	conversations.update(($convos) => {
		const convo = $convos.get(partnerPubkey);
		if (convo && convo.unreadCount > 0) {
			convo.unreadCount = 0;
			return new Map($convos);
		}
		return $convos;
	});
}

/** Set the active conversation (for unread management). */
export function setActiveConversation(partnerPubkey: string | null) {
	activeConversationPubkey.set(partnerPubkey);
	if (partnerPubkey) {
		markConversationAsRead(partnerPubkey);
	}
}

/** Clear all message state (on logout). */
export function clearMessages() {
	conversations.set(new Map());
	seenMessageIds.clear();
	activeConversationPubkey.set(null);
	messagesInitialized.set(false);
}

// ═══════════════════════════════════════════════════════════════
// SUBSCRIPTION MANAGEMENT
// ═══════════════════════════════════════════════════════════════

let activeSub: { stop: () => void } | null = null;
let activeNip04Sub: { stop: () => void } | null = null;
let activeInboxWatch: ReturnType<typeof watchOwnInboxes> | null = null;

/**
 * Initialize message subscription and load historical messages.
 * Call once from the app layout when user is authenticated.
 *
 * Starts live subscriptions for both NIP-17 (kind 1059) and NIP-04 (kind 4),
 * then loads historical messages in the background.
 */
export async function initMessageSubscription(ndkInstance: NDK, userPubkey: string) {
	if (!browser) return;
	if (!userPubkey) return;
	if (!hasEncryptionSupport()) return;

	// Prevent duplicate initialization
	if (get(messagesInitialized) || get(messagesLoading)) return;

	// Stop any existing subscriptions
	stopMessageSubscription();

	messagesLoading.set(true);

	const bestMethod = getBestEncryptionMethod();

	try {
		// 1. Start NIP-17 gift wrap subscription (if NIP-44 is available)
		if (bestMethod === 'nip44') {
			activeSub = subscribeToGiftWraps(ndkInstance, userPubkey, (message) => {
				addMessage(message, userPubkey);
			});
		}

		// The member's own inbox relays, which NDK above doesn't reach
		if (bestMethod === 'nip44') watchInboxes(ndkInstance, userPubkey);

		// 2. Start NIP-04 kind 4 subscription (received + sent)
		const nip04SeenIds = new Set<string>();

		const nip04ReceivedSub = ndkInstance.subscribe(
			{ kinds: [4 as number], '#p': [userPubkey] },
			{ closeOnEose: false }
		);

		const nip04SentSub = ndkInstance.subscribe(
			{ kinds: [4 as number], authors: [userPubkey] },
			{ closeOnEose: false }
		);

		const handleNip04Event = async (event: import('@nostr-dev-kit/ndk').NDKEvent) => {
			if (nip04SeenIds.has(event.id)) return;
			nip04SeenIds.add(event.id);

			const message = await decryptNip04Event(event, userPubkey);
			if (message) {
				addMessage(message, userPubkey);
			}
		};

		nip04ReceivedSub.on('event', handleNip04Event);
		nip04SentSub.on('event', handleNip04Event);

		activeNip04Sub = {
			stop: () => {
				nip04ReceivedSub.stop();
				nip04SentSub.stop();
				nip04SeenIds.clear();
			}
		};

		messagesInitialized.set(true);

		// 3. Load historical messages in background
		const historicalPromises: Promise<void>[] = [];
		const historyBatcher = createHistoryBatcher(userPubkey);

		// NIP-17 historical
		if (bestMethod === 'nip44') {
			historicalPromises.push(
				fetchHistoricalMessages(ndkInstance, userPubkey, (message) => {
					historyBatcher.add(message);
				}).then(() => {})
			);
		}

		// NIP-04 historical
		historicalPromises.push(
			fetchHistoricalNip04Messages(ndkInstance, userPubkey, (message) => {
				historyBatcher.add(message);
			}).then(() => {})
		);

		Promise.all(historicalPromises)
			.catch(() => {})
			.finally(() => {
				// Apply anything still sitting in the batch window.
				historyBatcher.flush();
				if (account === userPubkey) messagesLoading.set(false);
			});
	} catch {
		messagesLoading.set(false);
	}
}

/** Read the member's own inbox relays. */
export function watchInboxes(ndkInstance: NDK, userPubkey: string) {
	activeInboxWatch?.stop();
	const recent = Date.now() / 1000 - 3 * 24 * 60 * 60;
	const older = createHistoryBatcher(userPubkey);
	activeInboxWatch = watchOwnInboxes(ndkInstance, userPubkey, (message) => {
		// Months of old messages shouldn't show up as unread.
		if (message.created_at < recent) older.add(message);
		else addMessage(message, userPubkey);
	});
}

/**
 * Also read `url`, which was just added to the member's list. The connections
 * already open stay: opening them again would need another login, and an
 * extension or remote signer is asked only once per relay (see inboxLogin).
 */
export function watchAnotherInbox(url: string) {
	activeInboxWatch?.add(url);
}

/**
 * Fetch historical NIP-04 (kind 4) messages for the user.
 */
async function fetchHistoricalNip04Messages(
	ndkInstance: NDK,
	userPubkey: string,
	onMessage?: (message: DecryptedMessage) => void
): Promise<DecryptedMessage[]> {
	const sinceTimestamp = Math.round(Date.now() / 1000) - 3 * 24 * 60 * 60;

	let receivedEvents: Set<import('@nostr-dev-kit/ndk').NDKEvent>;
	let sentEvents: Set<import('@nostr-dev-kit/ndk').NDKEvent>;

	try {
		[receivedEvents, sentEvents] = await Promise.race([
			Promise.all([
				ndkInstance.fetchEvents({
					kinds: [4 as number],
					'#p': [userPubkey],
					since: sinceTimestamp
				}),
				ndkInstance.fetchEvents({
					kinds: [4 as number],
					authors: [userPubkey],
					since: sinceTimestamp
				})
			]),
			new Promise<[Set<import('@nostr-dev-kit/ndk').NDKEvent>, Set<import('@nostr-dev-kit/ndk').NDKEvent>]>((_, reject) =>
				setTimeout(() => reject(new Error('NIP-04 fetch timeout')), 10000)
			)
		]);
	} catch {
		return [];
	}

	const allEvents = new Map<string, import('@nostr-dev-kit/ndk').NDKEvent>();
	for (const event of receivedEvents) allEvents.set(event.id, event);
	for (const event of sentEvents) allEvents.set(event.id, event);

	const messages: DecryptedMessage[] = [];
	const eventArray = Array.from(allEvents.values());

	// Decrypt sequentially — browser signers can only handle one request at a time.
	// The decrypt queue in encryptionService serializes signer calls.
	for (const event of eventArray) {
		// The next account's signer can't open these, and may ask about each.
		if (account !== userPubkey) break;
		try {
			const message = await decryptNip04Event(event, userPubkey);
			if (message) {
				messages.push(message);
				if (onMessage) {
					onMessage(message);
				} else {
					addMessage(message, userPubkey);
				}
			}
		} catch {
			// Individual failures don't stop the rest
		}
	}

	return messages;
}

/** Stop the active message subscriptions. */
/**
 * Collects historical backfill messages and inserts them in batched
 * addMessages calls (~one per 250ms of decryption). Historical backfill
 * used addMessage per decrypted message — each paying a full Map copy +
 * per-conversation sort — which made loading N days of history O(N²)
 * store work on the main thread, right when a /messages deep link is
 * already busy with sequential signer decrypts.
 */
function createHistoryBatcher(userPubkey: string, flushMs = 250) {
	let batch: DecryptedMessage[] = [];
	let timer: ReturnType<typeof setTimeout> | null = null;

	function flush() {
		timer = null;
		if (batch.length === 0) return;
		const pending = batch;
		batch = [];
		addMessages(pending, userPubkey);
	}

	return {
		add(message: DecryptedMessage) {
			batch.push(message);
			if (timer === null) {
				timer = setTimeout(flush, flushMs);
			}
		},
		flush
	};
}

export function stopMessageSubscription() {
	if (activeSub) {
		activeSub.stop();
		activeSub = null;
	}
	if (activeNip04Sub) {
		activeNip04Sub.stop();
		activeNip04Sub = null;
	}
	activeInboxWatch?.stop();
	activeInboxWatch = null;
}

// ═══════════════════════════════════════════════════════════════
// ACCOUNT CHANGES
// ═══════════════════════════════════════════════════════════════

/**
 * Whose messages these are. One account's never stay on screen for the next, and
 * any still being decrypted for it are dropped as they arrive (see addMessage).
 */
let account = get(userPublickey) || '';
userPublickey.subscribe((pubkey) => {
	if ((pubkey || '') === account) return;
	const from = account;
	account = pubkey || '';
	if (!from) return;
	stopMessageSubscription();
	clearMessages();
	messagesLoading.set(false);
});

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

/** Extract the recipient pubkey from a kind 14 event's p tags. */
function getRecipientFromTags(tags: string[][]): string | null {
	const pTag = tags.find((t) => t[0] === 'p');
	return pTag ? pTag[1] : null;
}
