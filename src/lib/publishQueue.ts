/**
 * Publish Queue Service
 *
 * Provides resilient event publishing with:
 * - IndexedDB persistence for pending posts
 * - Automatic retry with exponential backoff
 * - Background sync when connection is restored
 * - Longer timeouts for slow relay connections
 *
 * This solves the "not enough relays to publish" error that occurs when
 * relay connections are slow or unstable.
 */

import { browser } from '$app/environment';
import { writable, get } from 'svelte/store';
import { onConnect, onDisconnect, isCurrentlyOnline } from '$lib/connectionMonitor';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

// Database configuration
const DB_NAME = 'zapcooking-publish-queue';
const DB_VERSION = 1;
const QUEUE_STORE = 'pendingPublishes';

// Retry configuration
const MAX_RETRIES = 3; // Reduced - if it fails 3 times, it's probably not going to work
const INITIAL_RETRY_DELAY = 2000; // 2 seconds
const MAX_RETRY_DELAY = 30000; // 30 seconds
const PUBLISH_TIMEOUT = 10000; // 10 seconds per relay
const STALE_ITEM_AGE = 30 * 60 * 1000; // 30 minutes - auto-cleanup stale items

// NIP-65 inbox routing — shared helper handles the kind:10002 lookup
// + capping. See $lib/nip65Routing for the algorithm details.
import { unionInboxRelayUrls } from '$lib/nip65Routing';
import { normalizeRelayUrl } from '$lib/relayListCache';
import { PANTRY_RELAY_URL, userPublickey } from '$lib/nostr';

/**
 * Kinds mirrored to pantry.zap.cooking on every `'all'`-mode publish.
 *
 * Only kind 30023: pantry's write policy exempts KindRecipe (30023) from
 * NIP-42 auth, so unauthed publishes land. Kind 35000 (gated/premium)
 * falls through to auth + membership gates and would be silently rejected
 * for most users — follow-up once authed 35000 writes + client auth during
 * publish are confirmed. Dashboard recipe count is 30023-only anyway.
 */
const PANTRY_MIRROR_KINDS = new Set([30023]);

/**
 * Represents a pending publish operation
 */
export interface PendingPublish {
  id: string;
  /** Who wrote it. Missing on posts queued before this was saved: those are never sent. */
  pubkey?: string;
  eventData: {
    kind: number;
    content: string;
    tags: string[][];
    created_at: number;
  };
  /** The draft it was published from, as it was then: deleted once this has been sent. */
  draft?: { id: string; updatedAt: number };
  relayMode: 'all' | 'pantry';
  createdAt: number;
  retryCount: number;
  lastAttempt: number | null;
  lastError: string | null;
  status: 'pending' | 'retrying' | 'failed' | 'success';
}

/**
 * Store for tracking queue state
 */
export interface PublishQueueState {
  pending: number;
  retrying: boolean;
  lastError: string | null;
}

export const publishQueueState = writable<PublishQueueState>({
  pending: 0,
  retrying: false,
  lastError: null
});

const ACCOUNT_CHANGED = 'The signed-in account changed';

/**
 * Publish Queue Manager
 */
class PublishQueueManager {
  private db: IDBDatabase | null = null;
  private dbReady!: Promise<void>;
  private dbReadyResolve!: () => void;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private isProcessing = false;
  /** How many times the connection has been lost. */
  private drops = 0;

  constructor() {
    this.dbReady = new Promise((resolve) => {
      this.dbReadyResolve = resolve;
    });

    if (browser) {
      this.initDatabase()
        // Re-point persisted garden-era queue items BEFORE dbReady
        // resolves: every read/retry path awaits ready(), so no item
        // can be retried with a decommissioned relay mode.
        .then(() => this.migrateLegacyRelayModes())
        .catch((error) => {
          console.warn('[PublishQueue] Failed to initialize:', error);
        })
        .finally(() => {
          this.dbReadyResolve();
          // Clean up stale items on startup, then retry what an earlier visit left
          this.cleanupStaleItems().then(() => this.scheduleRetry());
        });

      // Register for auto-sync when connection is restored
      onConnect(() => {
        console.log('[PublishQueue] Connection restored, processing queue');
        this.processQueue();
      });
      onDisconnect(() => {
        this.drops += 1;
      });

      // A post waits for its own author: show and retry only theirs.
      let last = get(userPublickey);
      userPublickey.subscribe((pubkey) => {
        if (pubkey === last) return;
        last = pubkey;
        this.updateQueueState();
        if (pubkey) this.scheduleRetry();
      });
    } else {
      this.dbReadyResolve();
    }
  }

  /**
   * Initialize IndexedDB database
   */
  private async initDatabase(): Promise<void> {
    if (!browser || typeof window === 'undefined') {
      return;
    }

    const idb = (globalThis as any).indexedDB;
    if (!idb) {
      console.warn('[PublishQueue] IndexedDB not available');
      return;
    }

    return new Promise((resolve, reject) => {
      const request = idb.open(DB_NAME, DB_VERSION);

      request.onerror = () => {
        console.error('[PublishQueue] Failed to open database:', request.error);
        reject(request.error);
      };

      request.onsuccess = () => {
        this.db = request.result;
        console.log('[PublishQueue] Database initialized');
        this.updateQueueState();
        resolve();
      };

      request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
        const db = (event.target as IDBOpenDBRequest).result;

        if (!db.objectStoreNames.contains(QUEUE_STORE)) {
          const store = db.createObjectStore(QUEUE_STORE, { keyPath: 'id' });
          store.createIndex('status', 'status', { unique: false });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
    });
  }

  /**
   * Wait for database to be ready
   */
  async ready(): Promise<void> {
    return this.dbReady;
  }

  /**
   * One-time migration: queue items persisted with the decommissioned
   * garden relay modes ('garden' / 'garden-pantry') are re-pointed at
   * 'all' so they publish to the full pool instead of retrying against
   * a dead relay forever. Uses raw transactions (not updatePublish)
   * because it runs before dbReady resolves.
   */
  private async migrateLegacyRelayModes(): Promise<void> {
    if (!this.db) return;

    // Persisted records may carry relay modes the current type no longer
    // allows — that's exactly what this migration repairs.
    type PersistedPublish = Omit<PendingPublish, 'relayMode'> & { relayMode: string };
    const items: PersistedPublish[] = await new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readonly');
      const request = transaction.objectStore(QUEUE_STORE).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });

    const legacy = items.filter(
      (i) => i.relayMode === 'garden' || i.relayMode === 'garden-pantry'
    );
    if (legacy.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      for (const item of legacy) {
        store.put({ ...item, relayMode: 'all' });
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });

    console.log(
      `[PublishQueue] Migrated ${legacy.length} queued item(s) from garden relay modes to 'all'`
    );
  }

  /**
   * Update the queue state store
   */
  private async updateQueueState(): Promise<void> {
    const pending = (await this.getPendingPublishes()).length;
    publishQueueState.update((s) => ({ ...s, pending }));
  }

  /**
   * Add an event to the publish queue
   */
  async queuePublish(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    pubkey: string,
    draft?: PendingPublish['draft']
  ): Promise<string> {
    await this.ready();

    const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const pendingPublish: PendingPublish = {
      id,
      pubkey,
      eventData: {
        kind: event.kind || 1,
        content: event.content,
        tags: event.tags.map((t) => [...t]),
        created_at: event.created_at || Math.floor(Date.now() / 1000)
      },
      draft,
      relayMode,
      createdAt: Date.now(),
      retryCount: 0,
      lastAttempt: null,
      lastError: null,
      status: 'pending'
    };

    if (!this.db) {
      // If DB not available, just return - we'll try to publish immediately
      console.warn('[PublishQueue] DB not available, skipping queue persistence');
      return id;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.add(pendingPublish);

      request.onsuccess = () => {
        this.updateQueueState();
        resolve(id);
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Get a pending publish by ID
   */
  private async getPublish(id: string): Promise<PendingPublish | null> {
    await this.ready();
    if (!this.db) return null;

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readonly');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.get(id);

      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Update a pending publish. Does nothing once it has been removed, so a
   * retry that fails after a sign-out can't put it back.
   */
  private async updatePublish(publish: PendingPublish): Promise<void> {
    await this.ready();
    if (!this.db) return;

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const existing = store.get(publish.id);
      existing.onerror = () => reject(existing.error);
      existing.onsuccess = () => {
        if (!existing.result) return resolve();
        const request = store.put(publish);
        request.onsuccess = () => {
          this.updateQueueState();
          resolve();
        };
        request.onerror = () => reject(request.error);
      };
    });
  }

  /**
   * Remove a pending publish (after success)
   */
  async removePublish(id: string): Promise<void> {
    await this.ready();
    if (!this.db) return;

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.delete(id);

      request.onsuccess = () => {
        this.updateQueueState();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  /** The signed-in account's pending publishes. */
  async getPendingPublishes(): Promise<PendingPublish[]> {
    const all = await this.getAllPending();
    const me = get(userPublickey);
    return me ? all.filter((p) => p.pubkey === me) : [];
  }

  /** Everyone's, including posts saved without an author. */
  private async getAllPending(): Promise<PendingPublish[]> {
    await this.ready();
    if (!this.db) return [];

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readonly');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.getAll();

      request.onsuccess = () => {
        const all = request.result || [];
        // Return pending and retrying items, sorted by createdAt
        const pending = all
          .filter((p) => p.status === 'pending' || p.status === 'retrying')
          .sort((a, b) => a.createdAt - b.createdAt);
        resolve(pending);
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Call before a try. Afterwards, the returned function says whether the
   * connection held throughout: if not, the try doesn't count.
   */
  private watchConnection(): () => boolean {
    const { drops } = this;
    const online = isCurrentlyOnline();
    return () => online && drops === this.drops;
  }

  /**
   * Publish an event with resilient retry logic
   *
   * This is the main entry point for publishing events.
   * It will attempt to publish immediately, and if that fails,
   * queue the event for background retry.
   *
   * It only ever goes out under the account that asked for it. If that
   * account signs out or is switched first, an unsigned event is refused
   * and nothing is queued.
   *
   * @param draft the draft it came from, deleted once a background retry sends it.
   *          On a first-try success that's the caller's to do.
   * @returns true if published successfully on first attempt,
   *          'queued' if queued for retry
   */
  async publishWithRetry(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'] = 'all',
    draft?: PendingPublish['draft']
  ): Promise<{ success: boolean; queued: boolean; error?: string }> {
    const author = event.pubkey || get(userPublickey);
    if (!author) return { success: false, queued: false, error: 'Not logged in' };

    // Clean up stale items first
    await this.cleanupStaleItems();
    const stayedOnline = this.watchConnection();

    // Try to publish immediately (DON'T queue first - only queue on failure)
    try {
      await this.attemptPublish(event, relayMode, author);

      // Success!
      return { success: true, queued: false };
    } catch (error: any) {
      console.warn('[PublishQueue] Initial publish failed:', error.message);
      const tries = stayedOnline() ? 1 : 0;

      // Signing out or switching account has already emptied the queue.
      await this.ready();
      if (get(userPublickey) !== author) {
        return { success: false, queued: false, error: ACCOUNT_CHANGED };
      }

      // Only queue AFTER failure - this prevents ghost items in the queue
      // when relays actually received the post but we timed out waiting for confirmation
      const queueId = await this.queuePublish(event, relayMode, author, draft);

      // Update the queued item with error info
      const pending = await this.getPublish(queueId);
      if (pending) {
        pending.lastAttempt = Date.now();
        pending.lastError = error.message || 'Unknown error';
        pending.status = 'retrying';
        pending.retryCount = tries;
        await this.updatePublish(pending);
      }

      publishQueueState.update((s) => ({ ...s, lastError: error.message }));

      // Schedule background retry
      this.scheduleRetry();

      return {
        success: false,
        queued: true,
        error: error.message || 'Failed to publish, will retry in background'
      };
    }
  }

  /**
   * Clean up stale items from the queue
   * Items older than STALE_ITEM_AGE are automatically removed
   */
  private async cleanupStaleItems(): Promise<void> {
    await this.ready();
    if (!this.db) return;

    try {
      const all = await this.getAllPending();
      const now = Date.now();
      let cleanedCount = 0;

      for (const item of all) {
        // Remove items older than STALE_ITEM_AGE
        if (now - item.createdAt > STALE_ITEM_AGE) {
          console.log(
            `[PublishQueue] Removing stale item ${item.id} (age: ${Math.round((now - item.createdAt) / 1000 / 60)}min)`
          );
          await this.removePublish(item.id);
          cleanedCount++;
        }
        // Also remove items that have exceeded max retries
        else if (item.retryCount >= MAX_RETRIES) {
          console.log(
            `[PublishQueue] Removing failed item ${item.id} (retries: ${item.retryCount})`
          );
          await this.removePublish(item.id);
          cleanedCount++;
        }
      }

      if (cleanedCount > 0) {
        console.log(`[PublishQueue] Cleaned up ${cleanedCount} stale/failed items`);
      }
    } catch (error) {
      console.warn('[PublishQueue] Error cleaning up stale items:', error);
    }
  }

  /**
   * Resolve the base relay URL list for a given relayMode. The user's
   * intent (e.g. "publish to pantry only") takes precedence — NIP-65
   * augmentation in attemptPublish is layered on top, never replaces.
   *
   * Relay URLs come from the canonical exports in $lib/nostr so changes
   * propagate everywhere instead of drifting between hardcoded literals.
   */
  private getBaseRelayUrls(relayMode: PendingPublish['relayMode'], ndkInstance: any): string[] {
    if (relayMode === 'pantry') return [PANTRY_RELAY_URL];
    // 'all' — every relay currently in the pool.
    const urls: string[] = [];
    if (ndkInstance?.pool?.relays) {
      for (const [url] of ndkInstance.pool.relays) urls.push(url);
    }
    return urls;
  }

  /**
   * Attempt to publish an event with extended timeout.
   *
   * Relay set construction:
   *   1. Base URLs from `relayMode` (pantry / all)
   *   1b. For kind:30023 on `'all'` mode, union pantry.zap.cooking so the
   *       live recipe-count dashboard stays current (see PANTRY_MIRROR_KINDS)
   *   2. NIP-65 augmentation: for every non-self pubkey in the event's `p`
   *      tags, add their published *read* (inbox) relays. This is what
   *      makes replies / mentions / reactions / zaps reach the recipient.
   *      Lookups go through `relayListCache` (SWR + IndexedDB), so they're
   *      typically a memory hit; bounded by INBOX_LOOKUP_TIMEOUT_MS so
   *      a slow network can't block publishing.
   *   3. Dedupe + cap at MAX_PUBLISH_RELAYS so a heavily p-tagged post
   *      can't fan out to 50+ relays.
   */
  private async attemptPublish(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    author: string
  ): Promise<void> {
    const { ndk, ensureNdkConnected } = await import('$lib/nostr');
    const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
    const ndkInstance = get(ndk);

    // Ensure NDK is connected before attempting to publish
    console.log('[PublishQueue] Ensuring NDK connection...');
    await ensureNdkConnected(5000);

    // Ensure signer is ready
    const { getAuthManager } = await import('$lib/authManager');
    const authManager = getAuthManager();
    if (authManager) {
      await authManager.ensureNip46SignerReady();
    }

    // Sign the event if not already signed
    if (!event.sig) {
      console.log('[PublishQueue] Signing event...');
      // An anonymous post puts a throwaway key on ndk.signer for a moment.
      const swap = authManager?.getSignerSwap();
      const signer = swap ? (swap.signer as typeof ndkInstance.signer) : ndkInstance.signer;
      if (!signer) throw new Error('No signer available. Please log in again.');
      const { pubkey } = await signer.user();
      // Everything above can take a while, and the account may have changed since.
      if (pubkey !== author || get(userPublickey) !== author) throw new Error(ACCOUNT_CHANGED);
      // Passed in, so another account signing in now can't sign this.
      await event.sign(signer);
    }

    console.log(`[PublishQueue] Publishing event (kind ${event.kind}) with mode: ${relayMode}`);
    console.log(`[PublishQueue] Event ID: ${event.id}`);

    // 1. Base URLs from relay mode (user's intent takes precedence).
    let baseUrls = this.getBaseRelayUrls(relayMode, ndkInstance);

    // 1b. Mirror kind:30023 recipes to pantry so the live recipe-count
    //     dashboard stays current. Pool usually omits pantry (it is not
    //     in standardRelays). Dedup both sides via normalizeRelayUrl so
    //     trailing-slash / casing variants don't double-add.
    if (
      relayMode === 'all' &&
      event.kind != null &&
      PANTRY_MIRROR_KINDS.has(event.kind)
    ) {
      const pantryKey = normalizeRelayUrl(PANTRY_RELAY_URL);
      if (!baseUrls.some((u) => normalizeRelayUrl(u) === pantryKey)) {
        baseUrls = [...baseUrls, PANTRY_RELAY_URL];
      }
    }

    // 2. Union with NIP-65 recipient inbox relays. Capped at the helper's
    //    MAX_PUBLISH_RELAYS so a heavily p-tagged post stays bounded.
    const targetRelays = await unionInboxRelayUrls(event, baseUrls);

    if (targetRelays.length === 0) {
      throw new Error('No relays available. Please check your internet connection.');
    }

    console.log(
      `[PublishQueue] base=${baseUrls.length} → ${targetRelays.length} relays after NIP-65 union`
    );

    // Materialize relays via getRelay(url, connect, temporary) — temporary=true
    // arms a 30s removal timer, skipped for relays in explicitRelayUrls.
    const relaysToPublish: any[] = [];
    for (const url of targetRelays) {
      const relay = ndkInstance.pool.getRelay(url, true, true);
      if (relay) relaysToPublish.push(relay);
    }

    // Best-effort parallel connect — failures don't block the publish.
    await Promise.all(relaysToPublish.map((r) => r.connect().catch(() => {})));
    await new Promise((resolve) => setTimeout(resolve, 100));

    for (const relay of relaysToPublish) {
      const status = relay.connectivity?.status;
      const statusName = status === 1 ? 'OPEN' : status === 0 ? 'CONNECTING' : 'CLOSED';
      console.log(`[PublishQueue] Relay ${relay.url}: ${statusName}`);
    }

    const relaySet = new NDKRelaySet(new Set(relaysToPublish), ndkInstance);
    const publishPromise = event.publish(relaySet, PUBLISH_TIMEOUT);

    console.log(`[PublishQueue] Publishing to relays:`, targetRelays);
    console.log(`[PublishQueue] Awaiting publish result (timeout: ${PUBLISH_TIMEOUT + 5000}ms)...`);

    // Add our own timeout wrapper
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        console.log('[PublishQueue] ⏱️ Timeout reached!');
        reject(new Error('Publishing timeout - relays may be slow or disconnected'));
      }, PUBLISH_TIMEOUT + 5000);
    });

    try {
      const publishedRelays = await Promise.race([publishPromise, timeoutPromise]);
      console.log('[PublishQueue] Publish promise resolved, checking result...');

      // Verify at least one relay received it
      if (!publishedRelays || publishedRelays.size === 0) {
        console.log('[PublishQueue] ❌ No relays in result set');
        throw new Error('No relays confirmed receipt of the event');
      }

      // Log which relays confirmed
      const confirmedUrls: string[] = [];
      for (const relay of publishedRelays) {
        confirmedUrls.push(relay.url || 'unknown');
      }
      console.log(
        `[PublishQueue] ✅ Published to ${publishedRelays.size} relay(s):`,
        confirmedUrls
      );
    } catch (publishError: any) {
      console.error('[PublishQueue] ❌ Publish failed:', publishError?.message || publishError);
      throw publishError;
    }
  }

  /**
   * Schedule a retry attempt
   */
  private scheduleRetry(delayOverride?: number): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }

    const delay = delayOverride ?? INITIAL_RETRY_DELAY;

    console.log(`[PublishQueue] Scheduling retry in ${delay}ms`);

    this.retryTimer = setTimeout(() => {
      this.processQueue();
    }, delay);
  }

  /**
   * Process the queue - retry all pending publishes
   */
  async processQueue(): Promise<void> {
    if (this.isProcessing) {
      console.log('[PublishQueue] Already processing, skipping');
      return;
    }

    if (!isCurrentlyOnline()) {
      console.log('[PublishQueue] Offline, skipping queue processing');
      return;
    }

    this.isProcessing = true;
    try {
      // One tab at a time, or each would ask the signer for the same post.
      const { locks } = navigator;
      if (!locks) return await this.sendPending();
      await locks.request(DB_NAME, { ifAvailable: true }, async (lock) => {
        if (lock) await this.sendPending();
        else this.scheduleRetry();
      });
    } catch (error) {
      console.warn('[PublishQueue] Processing failed, trying again later:', error);
      this.scheduleRetry(MAX_RETRY_DELAY);
    } finally {
      this.isProcessing = false;
    }
  }

  private async sendPending(): Promise<void> {
    publishQueueState.update((s) => ({ ...s, retrying: true }));

    try {
      const pending = await this.getPendingPublishes();

      if (pending.length === 0) {
        console.log('[PublishQueue] No pending publishes');
        return;
      }

      console.log(`[PublishQueue] Processing ${pending.length} pending publish(es)`);

      const { ndk } = await import('$lib/nostr');
      const { NDKEvent } = await import('@nostr-dev-kit/ndk');
      const ndkInstance = get(ndk);

      // After a reload the cook is still being signed back in, and a remote signer can
      // take a while. Until then a try would fail, and count.
      const { getAuthManager } = await import('$lib/authManager');
      if (!getAuthManager()?.getState().isAuthenticated) {
        this.scheduleRetry();
        return;
      }

      for (const item of pending) {
        // Signed out, or switched account, since the last one.
        const author = item.pubkey;
        if (!author || get(userPublickey) !== author) break;
        // Coming back online starts this again.
        if (!isCurrentlyOnline()) break;

        // Check if max retries exceeded
        if (item.retryCount >= MAX_RETRIES) {
          console.log(`[PublishQueue] Max retries exceeded for ${item.id}, marking as failed`);
          item.status = 'failed';
          await this.updatePublish(item);
          continue;
        }

        const stayedOnline = this.watchConnection();
        try {
          // Reconstruct the event
          const event = new NDKEvent(ndkInstance);
          event.kind = item.eventData.kind;
          event.content = item.eventData.content;
          event.tags = item.eventData.tags;
          event.created_at = item.eventData.created_at;

          await this.attemptPublish(event, item.relayMode, author);

          // Success!
          console.log(`[PublishQueue] Successfully published ${item.id}`);
          await this.removePublish(item.id);
          if (item.draft) {
            const { deletePublishedDraft } = await import('$lib/draftStore');
            deletePublishedDraft(item.draft);
          }
        } catch (error: any) {
          console.warn(`[PublishQueue] Retry failed for ${item.id}:`, error.message);
          if (get(userPublickey) !== author) break;

          if (stayedOnline()) item.retryCount++;
          item.lastAttempt = Date.now();
          item.lastError = error.message || 'Unknown error';
          await this.updatePublish(item);
        }
      }

      // Check if there are still pending items
      const remaining = await this.getPendingPublishes();
      if (remaining.length > 0) {
        // Schedule next retry with exponential backoff
        const maxRetryCount = Math.max(...remaining.map((r) => r.retryCount));
        const delay = Math.min(INITIAL_RETRY_DELAY * Math.pow(2, maxRetryCount), MAX_RETRY_DELAY);
        this.scheduleRetry(delay);
      }
    } finally {
      publishQueueState.update((s) => ({ ...s, retrying: false }));
    }
  }

  /**
   * Clear all pending publishes (use with caution)
   */
  async clearQueue(): Promise<void> {
    await this.ready();
    if (!this.db) return;

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.clear();

      request.onsuccess = () => {
        this.updateQueueState();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Get queue statistics
   */
  async getStats(): Promise<{ pending: number; failed: number; retrying: boolean }> {
    const all = await this.getPendingPublishes();
    const state = get(publishQueueState);

    return {
      pending: all.length,
      failed: all.filter((p) => p.retryCount >= MAX_RETRIES).length,
      retrying: state.retrying
    };
  }
}

// Export singleton instance
export const publishQueue = new PublishQueueManager();
