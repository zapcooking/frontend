/**
 * NIP-29 Relay-based Groups
 *
 * Implements group chat on the pantry relay (wss://pantry.zap.cooking).
 * Groups are relay-managed: the relay handles membership, metadata, and moderation.
 *
 * Event kinds used:
 * - 9: Chat message (send & receive)
 * - 9007: Create group (send)
 * - 9021: Join request (send)
 * - 39000: Group metadata (receive, signed by relay)
 */

import { get } from 'svelte/store';
import { contentWarning } from '$lib/contentWarning';
import { ndk, userPublickey, getCurrentRelays } from '$lib/nostr';
import { uploadToNostrBuild } from '$lib/mediaUpload';
import { shouldAutoAuth, ownRelayLists, takeAuthPrompt } from '$lib/relayAuthScope';
import {
	NDKEvent,
	NDKRelaySet,
	NDKPrivateKeySigner,
	NDKSubscriptionCacheUsage
} from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

const PANTRY_RELAY = 'wss://pantry.zap.cooking';

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface GroupMetadata {
	id: string;
	name: string;
	picture: string;
	about: string;
	isPrivate: boolean;
	isClosed: boolean;
	isRestricted: boolean;
	/** When the relay wrote this record, in seconds. */
	recordedAt?: number;
}

export interface GroupMessage {
	id: string;
	groupId: string;
	sender: string;
	content: string;
	/** Its custom emoji (NIP-30). */
	emojiTags?: string[][];
	created_at: number;
	status?: 'pending' | 'confirmed' | 'failed';
	tempId?: string;
	/** The sender's content warning: their reason, or '' without one. Not optional, so no copy drops it. */
	warning: string | undefined;
}

// ═══════════════════════════════════════════════════════════════
// RELAY CONNECTION
// ═══════════════════════════════════════════════════════════════

// Cached connection promise — reused across all operations
let pantryConnectionPromise: Promise<void> | null = null;
let connectedNdkInstance: NDK | null = null;
let authPolicySet = false;

// Global auth state — tracks NIP-42 auth independently of connection
let pantryAuthPromise: Promise<void> | null = null;
let pantryAuthResolved = false;
let resolveAuthPromise: (() => void) | null = null;
let authedListenerAttached = false;

function getPantryRelaySet(ndkInstance: NDK): NDKRelaySet {
	return NDKRelaySet.fromRelayUrls([PANTRY_RELAY], ndkInstance, true);
}

/**
 * Get the pantry relay instance from NDK's pool.
 */
function getPantryRelay(ndkInstance: NDK): any | null {
	const relaySet = getPantryRelaySet(ndkInstance);
	const relay = Array.from(relaySet.relays)[0];
	return relay || null;
}

/**
 * Initialize the global auth tracking promise.
 */
function initAuthTracking(): void {
	if (pantryAuthPromise && !pantryAuthResolved) return;
	pantryAuthResolved = false;
	pantryAuthPromise = new Promise<void>((resolve) => {
		resolveAuthPromise = () => {
			pantryAuthResolved = true;
			resolve();
		};
	});
}

/**
 * Set NIP-42 auto-sign auth policy on the NDK instance (global default).
 *
 * Scoped: it signs only for relays the reader chose (pantry, the app's
 * relay list, the reader's own NIP-65 / DM inbox lists; see
 * $lib/relayAuthScope). Every other relay in the pool gets no login.
 *
 * We use ndk.relayAuthDefaultPolicy instead of relay.authPolicy because
 * NDKRelaySet.fromRelayUrls() may trigger pool auto-connect, causing the
 * AUTH challenge to arrive before we can set relay.authPolicy on the
 * specific relay instance. The global default is checked as a fallback
 * by NDK for all relays (see NDK source: onAuthRequested).
 */
export function ensureAuthPolicy(ndkInstance: NDK): void {
	if (authPolicySet) return;
	initAuthTracking();

	const existingPolicy = ndkInstance.relayAuthDefaultPolicy;
	ndkInstance.relayAuthDefaultPolicy = async (relay: any, challenge: string) => {
		const isPantry =
			relay.url === PANTRY_RELAY ||
			relay.url === PANTRY_RELAY + '/' ||
			relay.url?.replace(/\/$/, '') === PANTRY_RELAY;

		if (
			!isPantry &&
			!(await shouldAutoAuth(relay.url, getCurrentRelays(), () =>
				ownRelayLists((f) => ndkInstance.fetchEvents(f), get(userPublickey))
			))
		) {
			return false;
		}

		if (!ndkInstance.signer) {
			if (isPantry) console.log('[NIP-29] NIP-42 auth challenge received, skipping (no signer)');
			if (resolveAuthPromise) resolveAuthPromise();
			return undefined;
		}

		// One signer prompt per relay per session (relayAuthScope). A local
		// key never prompts; anything else (extension, remote signer) may.
		const signerPrompts = !(ndkInstance.signer instanceof NDKPrivateKeySigner);
		if (!takeAuthPrompt(relay.url, get(userPublickey) || '', signerPrompts)) {
			return false;
		}

		if (isPantry) {
			console.log('[NIP-29] NIP-42 auth challenge received, signing...');
		}

		try {
			const signStart = performance.now();
			const event = new NDKEvent(ndkInstance);
			event.kind = 22242;
			event.tags = [
				['relay', relay.url],
				['challenge', challenge]
			];
			await event.sign();

			if (isPantry) {
				console.log(`[NIP-29] NIP-42 auth event signed in ${(performance.now() - signStart).toFixed(0)}ms`);
			}
			return event;
		} catch (e) {
			console.warn('[NIP-29] NIP-42 auth signing failed:', e);
			if (isPantry && resolveAuthPromise) resolveAuthPromise();
			return undefined;
		}
	};

	// If there was an existing policy, we've replaced it with ours, which
	// answers every relay's challenge but signs only for the allowed ones.

	authPolicySet = true;
}

/**
 * Attach 'authed' event listener to the pantry relay instance.
 * This resolves the global auth promise when auth completes.
 */
function attachAuthedListener(relay: any): void {
	if (authedListenerAttached) return;
	relay.on('authed', () => {
		console.log('[NIP-29] NIP-42 auth completed');
		if (resolveAuthPromise) resolveAuthPromise();
	});
	authedListenerAttached = true;
}

/**
 * Wait for NIP-42 auth to complete on the pantry relay.
 * Returns immediately if auth already completed.
 */
async function waitForPantryAuth(timeoutMs = 5000): Promise<boolean> {
	if (pantryAuthResolved) return true;
	if (!pantryAuthPromise) return false;

	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			console.warn('[NIP-29] Auth wait timeout after', timeoutMs, 'ms');
			resolve(false);
		}, timeoutMs);

		pantryAuthPromise!.then(() => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

/**
 * Ensure the pantry relay is connected and authenticated.
 * Caches the connection promise so multiple callers share one attempt.
 */
async function ensurePantryConnected(ndkInstance: NDK): Promise<void> {
	// Reset if NDK instance changed
	if (connectedNdkInstance !== ndkInstance) {
		pantryConnectionPromise = null;
		connectedNdkInstance = null;
		authPolicySet = false;
		pantryAuthPromise = null;
		pantryAuthResolved = false;
		resolveAuthPromise = null;
		authedListenerAttached = false;
	}

	if (pantryConnectionPromise) {
		return pantryConnectionPromise;
	}

	pantryConnectionPromise = doPantryConnect(ndkInstance);

	try {
		await pantryConnectionPromise;
		connectedNdkInstance = ndkInstance;
	} catch (e) {
		pantryConnectionPromise = null;
		connectedNdkInstance = null;
		throw e;
	}
}

async function doPantryConnect(ndkInstance: NDK): Promise<void> {
	const t0 = performance.now();
	const hasSigner = !!ndkInstance.signer;
	console.log('[NIP-29] Connecting to pantry relay...', hasSigner ? '(authenticated)' : '(anonymous)');

	// 1. Set global auth policy BEFORE getting the relay — this avoids the
	//    race condition where the pool auto-connects the relay and the AUTH
	//    challenge arrives before relay.authPolicy is set.
	ensureAuthPolicy(ndkInstance);

	// 2. Get (or create) the relay in NDK's pool
	const relay = getPantryRelay(ndkInstance);
	if (!relay) {
		throw new Error('Could not create pantry relay instance');
	}

	// 3. Attach 'authed' listener on the pool's relay instance
	attachAuthedListener(relay);

	const t1 = performance.now();

	// 4. Check if relay already connected (pool may have auto-connected it)
	const alreadyConnected = relay.connectivity?.status === 1;

	if (alreadyConnected && !pantryAuthResolved && hasSigner) {
		// Relay connected before our policy was set — AUTH challenge was likely
		// dropped. Disconnect and reconnect to get a fresh AUTH challenge.
		console.log('[NIP-29] Relay already connected without auth, reconnecting...');
		try {
			await relay.disconnect();
		} catch {
			// ignore disconnect errors
		}
		await new Promise((r) => setTimeout(r, 50));
	}

	if (!alreadyConnected || !pantryAuthResolved) {
		// Connect (or reconnect)
		try {
			await relay.connect();
		} catch {
			// connect() may throw, we'll poll below
		}

		// Wait for WebSocket open
		await new Promise<void>((resolve, reject) => {
			const timeoutMs = 8000;

			const cleanup = () => {
				clearTimeout(timer);
				clearInterval(poller);
				relay.removeListener('connect', onConnect);
				relay.removeListener('ready', onConnect);
			};

			const onConnect = () => {
				cleanup();
				resolve();
			};

			const timer = setTimeout(() => {
				cleanup();
				if (relay.connectivity?.status === 1) {
					resolve();
				} else {
					reject(new Error('Pantry relay connection timed out'));
				}
			}, timeoutMs);

			const poller = setInterval(() => {
				if (relay.connectivity?.status === 1) {
					cleanup();
					resolve();
				}
			}, 100);

			relay.on('connect', onConnect);
			relay.on('ready', onConnect);

			if (relay.connectivity?.status === 1) {
				cleanup();
				resolve();
			}
		});
	}

	const t2 = performance.now();
	console.log(`[NIP-29] WebSocket open (setup: ${(t1 - t0).toFixed(0)}ms, connect: ${(t2 - t1).toFixed(0)}ms)`);

	// 5. Wait for NIP-42 auth to complete (should be fast now that
	//    the global policy is in place and NIP-07 isn't contending)
	const authed = await waitForPantryAuth(hasSigner ? 5000 : 500);
	const t3 = performance.now();
	if (authed) {
		console.log(`[NIP-29] Auth completed in ${(t3 - t2).toFixed(0)}ms (total: ${(t3 - t0).toFixed(0)}ms)`);
	} else {
		console.warn(`[NIP-29] Auth timeout after ${(t3 - t2).toFixed(0)}ms — proceeding (operations may fail)`);
	}
}

/**
 * Ensure connected AND authenticated. Use this before operations that need auth.
 */
async function ensurePantryAuthed(ndkInstance: NDK): Promise<void> {
	await ensurePantryConnected(ndkInstance);
}

/**
 * Pre-connect and authenticate to the pantry relay in the background.
 * Call this early (e.g. after login) so the connection is ready by the
 * time the user navigates to /groups. Safe to call multiple times —
 * the connection promise is cached.
 */
export function preconnectPantry(ndkInstance: NDK): void {
	ensurePantryConnected(ndkInstance).catch((e) => {
		console.warn('[NIP-29] Background pre-connect failed:', e);
	});
}

/**
 * Reset cached connection (call on logout or relay switch).
 */
export function resetPantryConnection() {
	pantryConnectionPromise = null;
	connectedNdkInstance = null;
	authPolicySet = false;
	pantryAuthPromise = null;
	pantryAuthResolved = false;
	resolveAuthPromise = null;
	authedListenerAttached = false;
}

// ═══════════════════════════════════════════════════════════════
// GROUP DISCOVERY
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch all group metadata (kind 39000) from the pantry relay.
 * Uses a subscription with EOSE + timeout instead of fetchEvents
 * to handle the case where there are zero groups gracefully.
 */
export async function fetchGroups(ndkInstance: NDK): Promise<GroupMetadata[]> {
	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);

	return new Promise((resolve) => {
		const groups: GroupMetadata[] = [];
		const timeoutId = setTimeout(() => {
			console.log('[NIP-29] fetchGroups timeout, returning', groups.length, 'groups');
			sub.stop();
			resolve(groups);
		}, 4000);

		const sub = ndkInstance.subscribe(
			{ kinds: [39000 as number] },
			{ closeOnEose: true },
			relaySet
		);

		sub.on('event', (event: NDKEvent) => {
			const meta = parseGroupMetadata(event);
			if (meta) groups.push(meta);
		});

		sub.on('eose', () => {
			clearTimeout(timeoutId);
			console.log('[NIP-29] Fetched', groups.length, 'groups');
			resolve(groups);
		});
	});
}

/**
 * Callbacks for progressive rendering of group data.
 */
export interface GroupDataCallbacks {
	onMetadata: (meta: GroupMetadata) => void;
	onMembers: (groupId: string, members: string[]) => void;
	onMessage: (message: GroupMessage) => void;
}

/**
 * Fetch all group data (metadata, members, recent messages) in a single
 * batched subscription. Calls callbacks progressively as events arrive,
 * so the UI updates incrementally instead of waiting for everything.
 *
 * Returns a promise that resolves on EOSE or timeout.
 */
export async function fetchAllGroupData(
	ndkInstance: NDK,
	callbacks: GroupDataCallbacks,
	since?: number
): Promise<void> {
	const t0 = performance.now();
	await ensurePantryAuthed(ndkInstance);
	const t1 = performance.now();
	const relaySet = getPantryRelaySet(ndkInstance);
	// Use provided since (for incremental sync from cache), or default to 3 days
	const messageSince = since || Math.floor(Date.now() / 1000) - 3 * 24 * 60 * 60;

	return new Promise((resolve) => {
		const timeoutId = setTimeout(() => {
			const elapsed = performance.now() - t0;
			console.log(`[NIP-29] fetchAllGroupData timeout after ${elapsed.toFixed(0)}ms (${eventCount} events)`);
			sub.stop();
			resolve();
		}, 4000);

		// Track members per group with dedup (relay may send multiple 39002 events)
		const membersByGroup = new Map<string, Set<string>>();
		let eventCount = 0;

		const sub = ndkInstance.subscribe(
			[
				{ kinds: [39000 as number] },
				{ kinds: [39002 as number] },
				{ kinds: [9 as number], since: messageSince, limit: 500 }
			],
			{ closeOnEose: true },
			relaySet
		);

		sub.on('event', (event: NDKEvent) => {
			eventCount++;
			if (event.kind === 39000) {
				const meta = parseGroupMetadata(event);
				if (meta) callbacks.onMetadata(meta);
			} else if (event.kind === 39002) {
				const dTag = event.tags.find((t) => t[0] === 'd');
				if (!dTag?.[1]) return;
				const groupId = dTag[1];
				const existing = membersByGroup.get(groupId) || new Set<string>();
				for (const tag of event.tags) {
					if (tag[0] === 'p' && tag[1]) {
						existing.add(tag[1]);
					}
				}
				membersByGroup.set(groupId, existing);
				callbacks.onMembers(groupId, Array.from(existing));
			} else if (event.kind === 9) {
				const hTag = event.tags.find((t) => t[0] === 'h');
				if (!hTag?.[1]) return;
				callbacks.onMessage({
					id: event.id,
					groupId: hTag[1],
					sender: event.pubkey,
					content: event.content,
					warning: contentWarning(event) ?? undefined,
					emojiTags: event.tags.filter((t) => t[0] === 'emoji'),
					created_at: event.created_at || 0
				});
			}
		});

		sub.on('eose', () => {
			clearTimeout(timeoutId);
			const elapsed = performance.now() - t0;
			console.log(`[NIP-29] fetchAllGroupData EOSE in ${elapsed.toFixed(0)}ms (auth: ${(t1 - t0).toFixed(0)}ms, data: ${(elapsed - (t1 - t0)).toFixed(0)}ms, ${eventCount} events)`);
			resolve();
		});
	});
}

/**
 * Parse a kind 39000 event into GroupMetadata.
 */
function parseGroupMetadata(event: NDKEvent): GroupMetadata | null {
	const dTag = event.tags.find((t) => t[0] === 'd');
	if (!dTag || !dTag[1]) return null;

	const nameTag = event.tags.find((t) => t[0] === 'name');
	const pictureTag = event.tags.find((t) => t[0] === 'picture');
	const aboutTag = event.tags.find((t) => t[0] === 'about');
	const isPrivate = event.tags.some((t) => t[0] === 'private');
	const isClosed = event.tags.some((t) => t[0] === 'closed');
	const isRestricted = event.tags.some((t) => t[0] === 'restricted');

	return {
		id: dTag[1],
		name: nameTag?.[1] || dTag[1],
		picture: pictureTag?.[1] || '',
		about: aboutTag?.[1] || '',
		isPrivate,
		isClosed,
		isRestricted,
		recordedAt: event.created_at
	};
}

// ═══════════════════════════════════════════════════════════════
// GROUP MEMBERS
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch group members (kind 39002) for a specific group from the pantry relay.
 * These events are signed by the relay and contain `p` tags with member pubkeys.
 */
export async function fetchGroupMembers(
	ndkInstance: NDK,
	groupId: string
): Promise<string[]> {
	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);

	return new Promise((resolve) => {
		const members: string[] = [];
		const timeoutId = setTimeout(() => {
			sub.stop();
			resolve(members);
		}, 4000);

		const sub = ndkInstance.subscribe(
			{ kinds: [39002 as number], '#d': [groupId] },
			{ closeOnEose: true },
			relaySet
		);

		sub.on('event', (event: NDKEvent) => {
			for (const tag of event.tags) {
				if (tag[0] === 'p' && tag[1]) {
					members.push(tag[1]);
				}
			}
		});

		sub.on('eose', () => {
			clearTimeout(timeoutId);
			resolve(members);
		});
	});
}

// ═══════════════════════════════════════════════════════════════
// MESSAGES
// ═══════════════════════════════════════════════════════════════

/**
 * Send a kind 9 chat message to a group.
 */
export async function sendGroupMessage(groupId: string, content: string): Promise<GroupMessage> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');
	if (!content.trim()) throw new Error('Message cannot be empty');

	await ensurePantryAuthed(ndkInstance);

	const event = new NDKEvent(ndkInstance);
	event.kind = 9;
	event.content = content;
	event.tags = [['h', groupId]];

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await publishWithAuthRetry(event, relaySet, ndkInstance);

	console.log('[NIP-29] Message sent to group', groupId);

	return {
		id: event.id,
		groupId,
		sender: senderPubkey,
		content,
		warning: undefined,
		created_at: event.created_at || Math.round(Date.now() / 1000)
	};
}

/**
 * Fetch historical kind 9 messages for a specific group.
 * Uses subscription with EOSE + timeout.
 */
export async function fetchGroupMessages(
	ndkInstance: NDK,
	groupId: string,
	since?: number
): Promise<GroupMessage[]> {
	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);
	const sinceTimestamp = since || Math.round(Date.now() / 1000) - 40 * 24 * 60 * 60;

	return new Promise((resolve) => {
		const messages: GroupMessage[] = [];
		const timeoutId = setTimeout(() => {
			sub.stop();
			messages.sort((a, b) => a.created_at - b.created_at);
			resolve(messages);
		}, 21000);

		const sub = ndkInstance.subscribe(
			{ kinds: [9 as number], '#h': [groupId], since: sinceTimestamp },
			{ closeOnEose: true },
			relaySet
		);

		sub.on('event', (event: NDKEvent) => {
			const hTag = event.tags.find((t) => t[0] === 'h');
			if (hTag?.[1] === groupId) {
				messages.push({
					id: event.id,
					groupId,
					sender: event.pubkey,
					content: event.content,
					warning: contentWarning(event) ?? undefined,
					emojiTags: event.tags.filter((t) => t[0] === 'emoji'),
					created_at: event.created_at || 0
				});
			}
		});

		sub.on('eose', () => {
			clearTimeout(timeoutId);
			messages.sort((a, b) => a.created_at - b.created_at);
			resolve(messages);
		});
	});
}

/**
 * Fetch extended message history across all groups (background backfill).
 * Uses a longer timeout since this runs after the initial fast load.
 */
export async function fetchExtendedMessages(
	ndkInstance: NDK,
	onMessage: (message: GroupMessage) => void,
	since?: number
): Promise<void> {
	const t0 = performance.now();
	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);
	const sinceTimestamp = since || Math.round(Date.now() / 1000) - 40 * 24 * 60 * 60;
	let eventCount = 0;

	return new Promise((resolve) => {
		const timeoutId = setTimeout(() => {
			const elapsed = performance.now() - t0;
			console.log(`[NIP-29] fetchExtendedMessages timeout after ${elapsed.toFixed(0)}ms (${eventCount} events)`);
			sub.stop();
			resolve();
		}, 21000);

		const sub = ndkInstance.subscribe(
			{ kinds: [9 as number], since: sinceTimestamp },
			{ closeOnEose: true },
			relaySet
		);

		sub.on('event', (event: NDKEvent) => {
			eventCount++;
			const hTag = event.tags.find((t) => t[0] === 'h');
			if (!hTag?.[1]) return;
			onMessage({
				id: event.id,
				groupId: hTag[1],
				sender: event.pubkey,
				content: event.content,
				warning: contentWarning(event) ?? undefined,
				emojiTags: event.tags.filter((t) => t[0] === 'emoji'),
				created_at: event.created_at || 0
			});
		});

		sub.on('eose', () => {
			clearTimeout(timeoutId);
			const elapsed = performance.now() - t0;
			console.log(`[NIP-29] fetchExtendedMessages EOSE in ${elapsed.toFixed(0)}ms (${eventCount} events)`);
			resolve();
		});
	});
}

// ═══════════════════════════════════════════════════════════════
// SUBSCRIPTIONS
// ═══════════════════════════════════════════════════════════════

/**
 * A live subscription the relay refused (`auth-required:` / `restricted:`,
 * i.e. not logged in there or not a member) will never deliver: stop it
 * instead of keeping it for the tab's lifetime. Any other close (a dropped
 * socket) is left to NDK and the reconnect handler.
 */
export function stopWhenRefused(sub: {
	on: (event: 'closed', cb: (relay: unknown, reason: string) => void) => unknown;
	stop: () => void;
}): void {
	sub.on('closed', (_relay, reason) => {
		if (/^(auth-required|restricted):/.test(String(reason))) {
			console.log('[NIP-29] Subscription refused by the relay:', String(reason).slice(0, 60));
			sub.stop();
		}
	});
}

/**
 * Subscribe to live kind 9 chat messages across all groups on pantry.
 */
export async function subscribeToGroupMessages(
	ndkInstance: NDK,
	onMessage: (message: GroupMessage) => void,
	since?: number
): Promise<{ stop: () => void }> {
	const seenIds = new Set<string>();

	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);

	const sinceTs = since ?? Math.floor(Date.now() / 1000);
	console.log('[NIP-29] Starting group message subscription (since:', sinceTs, ')');

	const sub = ndkInstance.subscribe(
		{ kinds: [9 as number], since: sinceTs },
		{ closeOnEose: false },
		relaySet
	);

	sub.on('event', (event: NDKEvent) => {
		if (seenIds.has(event.id)) return;
		seenIds.add(event.id);

		const hTag = event.tags.find((t) => t[0] === 'h');
		if (!hTag?.[1]) return;

		onMessage({
			id: event.id,
			groupId: hTag[1],
			sender: event.pubkey,
			content: event.content,
			warning: contentWarning(event) ?? undefined,
			emojiTags: event.tags.filter((t) => t[0] === 'emoji'),
			created_at: event.created_at || 0
		});
	});

	sub.on('eose', () => {
		console.log('[NIP-29] Group message subscription EOSE, seen', seenIds.size, 'events');
	});

	stopWhenRefused(sub);

	return {
		stop: () => {
			sub.stop();
			seenIds.clear();
		}
	};
}

// ═══════════════════════════════════════════════════════════════
// PUBLISH WITH AUTH RETRY
// ═══════════════════════════════════════════════════════════════

/**
 * Publish an event to the relay set, retrying once after NIP-42 auth completes.
 *
 * The Pantry relay uses lazy NIP-42 auth: it only sends an AUTH challenge
 * when an operation requires authentication. This means the first publish
 * may fail with "auth-required", triggering the AUTH handshake. After auth
 * completes, we retry the publish.
 */
async function publishWithAuthRetry(
	event: NDKEvent,
	relaySet: NDKRelaySet,
	ndkInstance: NDK
): Promise<void> {
	try {
		await event.publish(relaySet);
	} catch (e: any) {
		// Check if the error is auth-related
		let isAuthError = false;
		if (e.errors instanceof Map) {
			for (const [, err] of e.errors) {
				if (String(err).includes('auth-required')) {
					isAuthError = true;
					break;
				}
			}
		}

		if (!isAuthError) {
			// Not an auth error — surface details and rethrow
			if (e.relayErrors) {
				console.error('[NIP-29] Publish relay errors:', e.relayErrors);
			}
			throw e;
		}

		console.log('[NIP-29] Auth required — waiting for NIP-42 handshake to complete...');

		const relay = getPantryRelay(ndkInstance);
		if (!relay) throw e;

		// Wait for the auth handshake to finish (auth policy is already handling it)
		await new Promise<void>((resolve) => {
			const onAuthed = () => {
				clearTimeout(timer);
				console.log('[NIP-29] Auth completed, retrying publish...');
				resolve();
			};

			const timer = setTimeout(() => {
				relay.removeListener('authed', onAuthed);
				console.warn('[NIP-29] Auth retry timeout');
				resolve();
			}, 10000);

			relay.on('authed', onAuthed);
		});

		// Retry the publish
		await event.publish(relaySet);
	}
}

// ═══════════════════════════════════════════════════════════════
// GROUP MANAGEMENT
// ═══════════════════════════════════════════════════════════════

/**
 * Two edits to one group are always this far apart, counted from the relay's
 * answer to the first (ZC-SEC-068).
 */
const EDIT_GAP_MS = 1500;
const groupEdits = new Map<string, Promise<unknown>>();

/** Run one edit after the group's earlier edits, and at least EDIT_GAP_MS later. */
function spacedEdit(groupId: string, edit: () => Promise<void>): Promise<void> {
	const mine = (groupEdits.get(groupId) ?? Promise.resolve()).then(edit);
	const after = mine
		.catch(() => {})
		.then(() => new Promise<void>((resolve) => setTimeout(resolve, EDIT_GAP_MS)))
		.then(() => {
			if (groupEdits.get(groupId) === after) groupEdits.delete(groupId);
		});
	groupEdits.set(groupId, after);
	return mine;
}

/**
 * Create an invite code for a group (kind 9009).
 * Returns the generated invite code.
 */
export async function createInvite(groupId: string): Promise<string> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');

	await ensurePantryAuthed(ndkInstance);

	const code = Array.from(crypto.getRandomValues(new Uint8Array(16)))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	const event = new NDKEvent(ndkInstance);
	event.kind = 9009;
	event.content = '';
	event.tags = [['h', groupId], ['code', code]];

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await publishWithAuthRetry(event, relaySet, ndkInstance);

	console.log('[NIP-29] Invite created for group', groupId);
	return code;
}

/**
 * Create a new group by sending a kind 9007 event to the pantry relay, which
 * makes every new group private.
 */
export async function createGroup(name: string, about?: string): Promise<string> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');
	if (!name.trim()) throw new Error('Group name is required');

	await ensurePantryAuthed(ndkInstance);

	// Generate a random group ID
	const groupId = Array.from(crypto.getRandomValues(new Uint8Array(16)))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	const event = new NDKEvent(ndkInstance);
	event.kind = 9007;
	event.content = '';
	event.tags = [['h', groupId]];

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await spacedEdit(groupId, () => publishWithAuthRetry(event, relaySet, ndkInstance));

	console.log('[NIP-29] Group created:', groupId);

	// Set metadata via kind 9002 (edit-metadata)
	if (name || about) {
		const metaEvent = new NDKEvent(ndkInstance);
		metaEvent.kind = 9002;
		metaEvent.content = '';
		metaEvent.tags = [['h', groupId]];
		if (name) metaEvent.tags.push(['name', name]);
		if (about) metaEvent.tags.push(['about', about]);

		await metaEvent.sign();
		await spacedEdit(groupId, () => publishWithAuthRetry(metaEvent, relaySet, ndkInstance));
		console.log('[NIP-29] Group metadata set for', groupId);
	}

	return groupId;
}

/**
 * Add a user to a group by sending a kind 9000 (put-user) event.
 * Only group admins can add members.
 */
export async function addGroupMember(
	groupId: string,
	memberPubkey: string,
	role: string = 'member'
): Promise<void> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');
	if (!memberPubkey.trim()) throw new Error('Member pubkey is required');

	await ensurePantryAuthed(ndkInstance);

	const event = new NDKEvent(ndkInstance);
	event.kind = 9000;
	event.content = '';
	event.tags = [
		['h', groupId],
		['p', memberPubkey, role]
	];

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await publishWithAuthRetry(event, relaySet, ndkInstance);

	console.log('[NIP-29] Added member', memberPubkey, 'to group', groupId, 'as', role);
}

/**
 * Send a join request (kind 9021) to a group.
 * @param inviteCode - optional invite code for invite-only groups
 */
export async function joinGroup(groupId: string, inviteCode?: string): Promise<void> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');

	await ensurePantryAuthed(ndkInstance);

	const event = new NDKEvent(ndkInstance);
	event.kind = 9021;
	event.content = '';
	event.tags = [['h', groupId]];
	if (inviteCode) {
		event.tags.push(['code', inviteCode]);
	}

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await publishWithAuthRetry(event, relaySet, ndkInstance);

	console.log('[NIP-29] Join request sent for group', groupId);
}

/**
 * Edit group metadata via kind 9002 (edit-metadata).
 * Supports updating name, about, picture, and visibility fields.
 * The relay changes the visibility only when the edit names it (`public` or
 * `private`). To change it, use changeGroupVisibility in the group store, which
 * also reads back what the relay did.
 */
export async function editGroupMetadata(
	groupId: string,
	fields: { name?: string; about?: string; picture?: string; visibility?: 'public' | 'private' },
	/** Called just before the edit goes to the relay. Until then nothing was sent. */
	onSending?: () => void
): Promise<void> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');

	await ensurePantryAuthed(ndkInstance);

	const event = new NDKEvent(ndkInstance);
	event.kind = 9002;
	event.content = '';
	event.tags = [['h', groupId]];
	if (fields.name !== undefined) event.tags.push(['name', fields.name]);
	if (fields.about !== undefined) event.tags.push(['about', fields.about]);
	if (fields.picture !== undefined) event.tags.push(['picture', fields.picture]);
	if (fields.visibility) event.tags.push([fields.visibility]);

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await spacedEdit(groupId, () => {
		onSending?.();
		return publishWithAuthRetry(event, relaySet, ndkInstance);
	});

	console.log('[NIP-29] Group metadata updated for', groupId);
}

/**
 * A group's own record (kind 39000), asked from the pantry relay and never from
 * a cache. Null when no record came back.
 */
export async function readGroupMetadata(groupId: string): Promise<GroupMetadata | null> {
	const ndkInstance = get(ndk);
	await ensurePantryAuthed(ndkInstance);
	const relaySet = getPantryRelaySet(ndkInstance);

	return new Promise((resolve) => {
		let newest: NDKEvent | null = null;
		const finish = () => {
			clearTimeout(timer);
			sub.stop();
			resolve(newest && parseGroupMetadata(newest));
		};
		const timer = setTimeout(finish, 4000);

		const sub = ndkInstance.subscribe(
			{ kinds: [39000 as number], '#d': [groupId] },
			{ closeOnEose: true, groupable: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
			relaySet
		);
		sub.on('event', (event: NDKEvent) => {
			if (!event.tags.some((t) => t[0] === 'd' && t[1] === groupId)) return;
			const newer = (event.created_at || 0) - (newest?.created_at || 0);
			// Two records from the same second: believe the one that says public.
			if (!newest || newer > 0 || (newer === 0 && !event.tags.some((t) => t[0] === 'private'))) {
				newest = event;
			}
		});
		sub.on('eose', finish);
	});
}

/**
 * What the relay said to an edit. `unknown` is no answer, or one we can't read.
 * `unsent` is an edit that never went out, as when signing was cancelled.
 */
export type EditAnswer = 'accepted' | 'refused' | 'unknown' | 'unsent';

/** The words a relay starts a refusal with (NIP-01). */
const REFUSAL = /^(auth-required|restricted|blocked|invalid|rate-limited|pow):/;

/** Ask the relay to make a group public or private, and return its answer. */
export async function setGroupVisibility(
	groupId: string,
	visibility: 'public' | 'private'
): Promise<EditAnswer> {
	let sending = false;
	try {
		await editGroupMetadata(groupId, { visibility }, () => (sending = true));
		return 'accepted';
	} catch (e) {
		console.error('[NIP-29] Visibility change failed:', e);
		if (!sending) return 'unsent';
		const errors = (e as { errors?: unknown }).errors;
		const reasons = errors instanceof Map ? [...errors.values()] : [];
		return reasons.some((r) => REFUSAL.test(r?.message ?? '')) ? 'refused' : 'unknown';
	}
}

/**
 * Delete a group by sending a kind 9008 (delete-group) event.
 * Only group admins can delete groups.
 */
export async function deleteGroup(groupId: string): Promise<void> {
	const ndkInstance = get(ndk);
	const senderPubkey = get(userPublickey);

	if (!senderPubkey) throw new Error('Not logged in');

	await ensurePantryAuthed(ndkInstance);

	const event = new NDKEvent(ndkInstance);
	event.kind = 9008;
	event.content = '';
	event.tags = [['h', groupId]];

	await event.sign();

	const relaySet = getPantryRelaySet(ndkInstance);
	await publishWithAuthRetry(event, relaySet, ndkInstance);

	console.log('[NIP-29] Group deleted:', groupId);
}

/**
 * Upload an image to nostr.build and return the URL. The shared helper takes
 * the photo's location out first.
 */
export async function uploadGroupPicture(file: File): Promise<string> {
	const ndkInstance = get(ndk);
	if (!ndkInstance.signer) throw new Error('Not authenticated');

	const body = new FormData();
	body.append('file[]', file);
	const result = await uploadToNostrBuild(ndkInstance, body);

	const imageUrl = result?.data?.[0]?.url;
	if (!imageUrl) throw new Error('No URL returned from upload');
	return imageUrl;
}
