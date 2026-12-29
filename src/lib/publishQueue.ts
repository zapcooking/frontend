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
 *
 * Posts, votes and pack deletions are tried for a day, or until three tries
 * have failed. Then they are `stopped`: never sent again by themselves, and
 * kept for the cook to see in My Kitchen › Scheduled until they post it again,
 * remove it or sign out. Recipes keep shorter rules (see cleanupStaleItems):
 * the cook still has the draft.
 */

import { browser } from '$app/environment';
import { writable, get } from 'svelte/store';
import { onConnect, onDisconnect, isCurrentlyOnline } from '$lib/connectionMonitor';
import type { NDKEvent, NostrEvent } from '@nostr-dev-kit/ndk';
import { showToast } from '$lib/toast';
import { signerAnswer } from '$lib/signerWait';
import { formatCoordinate } from '$lib/coordinate';
import { eventIdPath } from '$lib/utils/eventUrl';
import {
  ALREADY_SENT_COPY,
  KEEP_TRYING_MS,
  SCHEDULED_PATH,
  isRecipe,
  isUnsent,
  isWaiting,
  stoppedCopy,
  unsentType
} from '$lib/unsentItems';
import type { SentLookup } from '$lib/sentLookup';

// Database configuration
const DB_NAME = 'zapcooking-publish-queue';
const DB_VERSION = 1;
const QUEUE_STORE = 'pendingPublishes';

// Retry configuration
const MAX_RETRIES = 3; // Reduced - if it fails 3 times, it's probably not going to work
const INITIAL_RETRY_DELAY = 2000; // 2 seconds
const MAX_RETRY_DELAY = 30000; // 30 seconds
const PUBLISH_TIMEOUT = 10000; // 10 seconds per relay
const STALE_ITEM_AGE = 30 * 60 * 1000; // 30 minutes - recipes, and posts saved without an author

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
  /** `failed` is a recipe that gave up, or anything that did before `stopped` existed. */
  status: 'pending' | 'retrying' | 'stopped' | 'failed' | 'success';
  /** Once stopped: the relays have answered that they don't have it. */
  checked?: boolean;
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

/** The signed-in account's posts, votes and pack deletions that aren't sent yet, newest first. */
export const unsentItems = writable<PendingPublish[]>([]);
/** Those being sent right now in this tab. They can't be removed. */
export const sendingItems = writable<ReadonlySet<string>>(new Set());

const TOAST_MS = 12000;
/** Between tabs: the queue changed, this was sent from it, or it gave up on this recipe. */
type TabMessage = { sent?: NostrEvent; gaveUp?: string };

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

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
  /** Stopped items looked for on the relays since the connection last came back. */
  private asked = new Set<string>();
  private tabs: BroadcastChannel | null = null;
  private sentListeners = new Set<(event: NostrEvent) => void>();
  private gaveUpListeners = new Set<(address: string) => void>();

  constructor() {
    this.dbReady = new Promise((resolve) => {
      this.dbReadyResolve = resolve;
    });

    if (browser) {
      if (typeof BroadcastChannel !== 'undefined') {
        this.tabs = new BroadcastChannel(DB_NAME);
        this.tabs.onmessage = ({ data }: MessageEvent<TabMessage>) => {
          if (data.sent) this.tellSent(data.sent);
          if (data.gaveUp) this.tellGaveUp(data.gaveUp);
          this.updateQueueState();
        };
      }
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
        this.asked.clear();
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
        unsentItems.set([]);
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
    const me = get(userPublickey);
    const all = await this.getMine();
    // Still on its first try: it isn't late yet, so nothing says it's waiting.
    const trying = all.some((p) => !p.lastAttempt) ? await this.beingSent() : new Set<string>();
    const mine = all.filter((p) => p.lastAttempt || !trying.has(p.id));
    // Changed meanwhile: that starts this again.
    if (get(userPublickey) !== me) return;
    // It may be another tab's, and that tab may be closed halfway: look again later.
    if (mine.length < all.length && !this.retryTimer) this.scheduleRetry(MAX_RETRY_DELAY);
    publishQueueState.update((s) => ({ ...s, pending: mine.filter(isWaiting).length }));
    unsentItems.set(mine.filter((p) => !isRecipe(p) && isUnsent(p)).reverse());
  }

  /** After a change: this tab's stores, and the other tabs'. */
  private changed(message: TabMessage = {}): void {
    this.updateQueueState();
    this.tabs?.postMessage(message);
  }

  /** Called with each event the queue sends later, or finds was sent already. */
  onSent(listener: (event: NostrEvent) => void): () => void {
    this.sentListeners.add(listener);
    return () => this.sentListeners.delete(listener);
  }

  private tellSent(event: NostrEvent): void {
    for (const listener of this.sentListeners) listener(event);
  }

  /**
   * Called with the address of each recipe the queue stops trying to send. Recipes
   * have no row in Scheduled, so the page that published it says so.
   */
  onRecipeGaveUp(listener: (address: string) => void): () => void {
    this.gaveUpListeners.add(listener);
    return () => this.gaveUpListeners.delete(listener);
  }

  private tellGaveUp(address: string): void {
    for (const listener of this.gaveUpListeners) listener(address);
  }

  private recipeGaveUp(item: PendingPublish): void {
    if (!isRecipe(item) || !item.pubkey) return;
    const identifier = item.eventData.tags.find((t) => t[0] === 'd')?.[1] ?? '';
    const gaveUp = formatCoordinate({ kind: item.eventData.kind, pubkey: item.pubkey, identifier });
    this.tellGaveUp(gaveUp);
    this.tabs?.postMessage({ gaveUp });
  }

  /**
   * Add an event to the publish queue
   * @returns its id, or null if this browser can't save it
   */
  async queuePublish(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    pubkey: string,
    draft?: PendingPublish['draft'],
    id: string = newId()
  ): Promise<string | null> {
    await this.ready();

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
      console.warn('[PublishQueue] DB not available, skipping queue persistence');
      return null;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.add(pendingPublish);

      request.onsuccess = () => {
        this.changed();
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
   * @returns whether it was still there
   */
  private async updatePublish(publish: PendingPublish): Promise<boolean> {
    await this.ready();
    if (!this.db) return false;

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readwrite');
      const store = transaction.objectStore(QUEUE_STORE);
      const existing = store.get(publish.id);
      existing.onerror = () => reject(existing.error);
      existing.onsuccess = () => {
        if (!existing.result) return resolve(false);
        const request = store.put(publish);
        request.onsuccess = () => {
          this.changed();
          resolve(true);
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
        this.changed();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  /** The signed-in account's pending publishes. */
  async getPendingPublishes(): Promise<PendingPublish[]> {
    return (await this.getMine()).filter(isWaiting);
  }

  /** Everything the signed-in account has here, oldest first. */
  private async getMine(): Promise<PendingPublish[]> {
    const me = get(userPublickey);
    return me ? (await this.getAll()).filter((p) => p.pubkey === me) : [];
  }

  /** How many of the signed-in account's items signing out would delete. */
  async countUnsent(): Promise<number> {
    await this.cleanupStaleItems();
    return (await this.getMine()).filter(isUnsent).length;
  }

  /** Everyone's, including posts saved without an author. */
  private async getAllPending(): Promise<PendingPublish[]> {
    return (await this.getAll()).filter(isWaiting);
  }

  private async getAll(): Promise<PendingPublish[]> {
    await this.ready();
    if (!this.db) return [];

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction([QUEUE_STORE], 'readonly');
      const store = transaction.objectStore(QUEUE_STORE);
      const request = store.getAll();

      request.onsuccess = () => {
        const all: PendingPublish[] = request.result || [];
        resolve(all.sort((a, b) => a.createdAt - b.createdAt));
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
   * This is the main entry point for publishing events. The event is saved
   * first, so closing the page halfway doesn't lose it, then sent. It's removed
   * once a relay has it; if that fails, it's retried in the background.
   *
   * It only ever goes out under the account that asked for it. If that
   * account signs out or is switched first, an unsigned event is refused
   * and nothing is queued.
   *
   * @param draft the draft it came from, deleted once a background retry sends it.
   *          On a first-try success that's the caller's to do.
   * @param replaces unsent items this takes the place of: removed once it has been
   *          saved or sent.
   * @param onSaved called once it's safe on this device, before it's sent. Never
   *          called if the browser can't save it: keep the text until it's sent.
   * @returns success if published on the first attempt, queued if it will be retried
   */
  async publishWithRetry(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'] = 'all',
    draft?: PendingPublish['draft'],
    replaces: string[] = [],
    onSaved?: () => void
  ): Promise<{ success: boolean; queued: boolean; error?: string }> {
    const author = event.pubkey || get(userPublickey);
    if (!author) return { success: false, queued: false, error: 'Not logged in' };
    // Every try has to be the same event, so relays keep one.
    event.created_at ??= Math.floor(Date.now() / 1000);

    // Clean up stale items first
    await this.cleanupStaleItems();

    const id = newId();
    let started = false;
    const firstTry = async () => {
      started = true;
      const saved = await this.save(id, event, relayMode, author, draft);
      if (saved) {
        for (const old of replaces) await this.removePublish(old);
        onSaved?.();
      }
      const stayedOnline = this.watchConnection();
      try {
        // Not saved, so nothing tries again and the composer waits for this: not forever.
        await this.attemptPublish(event, relayMode, author, saved ? undefined : signerAnswer);
      } catch (error: any) {
        console.warn('[PublishQueue] Initial publish failed:', error.message);
        // Signing out or switching account has already emptied the queue.
        if (get(userPublickey) !== author) {
          return { success: false, queued: false, error: ACCOUNT_CHANGED };
        }
        const item = saved && (await this.getPublish(id));
        const queued =
          !!item &&
          (await this.updatePublish({
            ...item,
            status: 'retrying',
            lastAttempt: Date.now(),
            lastError: error.message || 'Unknown error',
            retryCount: stayedOnline() ? 1 : 0
          }));
        publishQueueState.update((s) => ({ ...s, lastError: error.message }));
        return { success: false, queued, error: error.message || 'Failed to publish' };
      }
      if (saved) await this.removePublish(id);
      else for (const old of replaces) await this.removePublish(old);
      return { success: true, queued: false };
    };
    const result = await this.sending(id, firstTry).catch((error) => {
      if (started) throw error;
      // No lock to be had in this browser. It's still worth sending.
      console.warn('[PublishQueue] Sending without a lock:', error);
      return firstTry();
    });

    // Null can't happen: nothing else knows this id.
    if (result?.queued) this.scheduleRetry();
    return result ?? { success: false, queued: false, error: 'Failed to publish' };
  }

  /** Save before the first try. @returns false if it's not on this device. */
  private async save(
    id: string,
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    author: string,
    draft?: PendingPublish['draft']
  ): Promise<boolean> {
    // Signed out meanwhile: the queue has been emptied, and stays so.
    if (get(userPublickey) !== author) return false;
    try {
      return !!(await this.queuePublish(event, relayMode, author, draft, id));
    } catch (error) {
      console.warn('[PublishQueue] Could not save before sending:', error);
      return false;
    }
  }

  /**
   * Clean up stale items from the queue
   * Recipes older than STALE_ITEM_AGE are automatically removed, and so is
   * anything saved without an author. The rest is kept (see stopOld).
   */
  private async cleanupStaleItems(): Promise<void> {
    await this.ready();
    if (!this.db) return;

    try {
      const all = (await this.getAllPending()).filter((p) => isRecipe(p) || !p.pubkey);
      const now = Date.now();
      let cleanedCount = 0;

      for (const item of all) {
        // Remove items older than STALE_ITEM_AGE
        if (now - item.createdAt > STALE_ITEM_AGE) {
          console.log(
            `[PublishQueue] Removing stale item ${item.id} (age: ${Math.round((now - item.createdAt) / 1000 / 60)}min)`
          );
          await this.removePublish(item.id);
          this.recipeGaveUp(item);
          cleanedCount++;
        }
        // Also remove items that have exceeded max retries
        else if (item.retryCount >= MAX_RETRIES) {
          console.log(
            `[PublishQueue] Removing failed item ${item.id} (retries: ${item.retryCount})`
          );
          await this.removePublish(item.id);
          this.recipeGaveUp(item);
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
   * Where an event goes.
   *
   * Relay set construction:
   *   1. Base URLs from `relayMode` (pantry / all)
   *   1b. For kind:30023 on `'all'` mode, union pantry.zap.cooking so the
   *       live recipe-count dashboard stays current (see PANTRY_MIRROR_KINDS)
   *   2. NIP-65 augmentation (never for `'pantry'`): for every non-self pubkey in the event's `p`
   *      tags, add their published *read* (inbox) relays. This is what
   *      makes replies / mentions / reactions / zaps reach the recipient.
   *      Lookups go through `relayListCache` (SWR + IndexedDB), so they're
   *      typically a memory hit; bounded by INBOX_LOOKUP_TIMEOUT_MS so
   *      a slow network can't block publishing.
   *   3. Dedupe + cap at MAX_PUBLISH_RELAYS so a heavily p-tagged post
   *      can't fan out to 50+ relays.
   */
  private async relayUrlsFor(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    ndkInstance: any
  ): Promise<string[]> {
    // "Pantry only" means only there: not the inboxes of the people it mentions.
    if (relayMode === 'pantry') return [PANTRY_RELAY_URL];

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
    const urls = await unionInboxRelayUrls(event, baseUrls);
    console.log(
      `[PublishQueue] base=${baseUrls.length} → ${urls.length} relays after NIP-65 union`
    );
    return urls;
  }

  /** Attempt to publish an event with extended timeout. */
  private async attemptPublish(
    event: NDKEvent,
    relayMode: PendingPublish['relayMode'],
    author: string,
    askSigner: <T>(asked: Promise<T>) => Promise<T> = (asked) => asked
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
      await askSigner(event.sign(signer));
    }

    console.log(`[PublishQueue] Publishing event (kind ${event.kind}) with mode: ${relayMode}`);
    console.log(`[PublishQueue] Event ID: ${event.id}`);

    const targetRelays = await this.relayUrlsFor(event, relayMode, ndkInstance);

    if (targetRelays.length === 0) {
      throw new Error('No relays available. Please check your internet connection.');
    }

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
      this.retryTimer = null;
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
      await this.stopOld();
      if (!isCurrentlyOnline()) {
        console.log('[PublishQueue] Offline, skipping queue processing');
        return;
      }

      const pending = await this.getPendingPublishes();

      if (pending.length === 0) {
        console.log('[PublishQueue] No pending publishes');
        return;
      }

      console.log(`[PublishQueue] Processing ${pending.length} pending publish(es)`);

      const { ndk } = await import('$lib/nostr');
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

        // Null: the cook is removing it, here or in another tab.
        const same = await this.sending(item.id, () => this.sendOne(item.id, author, ndkInstance));
        if (same === false) break;
      }

      // Those that have just failed for the last time.
      await this.stopOld();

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

  /** Try one again. @returns false once its author is no longer signed in. */
  private async sendOne(id: string, author: string, ndkInstance: any): Promise<boolean> {
    // As it is now: another tab may have changed or removed it.
    const item = await this.getPublish(id);
    if (!item || !isWaiting(item)) return true;

    // Check if max retries exceeded
    if (item.retryCount >= MAX_RETRIES) {
      console.log(`[PublishQueue] Max retries exceeded for ${item.id}, marking as failed`);
      item.status = 'failed';
      if (await this.updatePublish(item)) this.recipeGaveUp(item);
      return true;
    }

    const stayedOnline = this.watchConnection();
    try {
      const event = await this.rebuild(item, ndkInstance);
      await this.attemptPublish(event, item.relayMode, author);

      // Success!
      console.log(`[PublishQueue] Successfully published ${item.id}`);
      await this.sentItem(item, event);
    } catch (error: any) {
      console.warn(`[PublishQueue] Retry failed for ${item.id}:`, error.message);
      if (get(userPublickey) !== author) return false;

      if (stayedOnline()) item.retryCount++;
      item.lastAttempt = Date.now();
      item.lastError = error.message || 'Unknown error';
      await this.updatePublish(item);
    }
    return true;
  }

  private async rebuild({ eventData }: PendingPublish, ndkInstance: any): Promise<NDKEvent> {
    const { NDKEvent } = await import('@nostr-dev-kit/ndk');
    const event = new NDKEvent(ndkInstance);
    event.kind = eventData.kind;
    event.content = eventData.content;
    event.tags = eventData.tags.map((t) => [...t]);
    event.created_at = eventData.created_at;
    return event;
  }

  /** It's on a relay: tell whoever shows it, then take it out of the queue. */
  private async sentItem(item: PendingPublish, event: NDKEvent): Promise<void> {
    const sent = event.rawEvent() as NostrEvent;
    this.tellSent(sent);
    this.tabs?.postMessage({ sent });
    await this.removePublish(item.id);
    if (item.draft) {
      const { deletePublishedDraft } = await import('$lib/draftStore');
      deletePublishedDraft(item.draft);
    }
  }

  /** Run with an item to ourselves, across tabs. Null if it's taken. */
  private async withItem<T>(id: string, run: () => Promise<T>): Promise<T | null> {
    const { locks } = navigator;
    if (!locks) return get(sendingItems).has(id) ? null : run();
    return locks.request(`${DB_NAME}:${id}`, { ifAvailable: true }, async (lock) =>
      lock ? run() : null
    ) as Promise<T | null>;
  }

  /** The same, for sending it. */
  private sending<T>(id: string, run: () => Promise<T>): Promise<T | null> {
    const mark = (on: boolean) =>
      sendingItems.update((ids) => new Set(on ? [...ids, id] : [...ids].filter((i) => i !== id)));
    return this.withItem(id, async () => {
      mark(true);
      try {
        return await run();
      } finally {
        mark(false);
      }
    });
  }

  /** Those being sent right now, in any tab. */
  private async beingSent(): Promise<ReadonlySet<string>> {
    const held = (await navigator.locks?.query?.())?.held;
    if (!held) return get(sendingItems);
    return new Set(held.map((lock) => (lock.name ?? '').slice(DB_NAME.length + 1)));
  }

  /**
   * Stop trying what is a day old or has had its tries, unless it turns out a
   * relay has it. Anything stopped while the relays couldn't be asked is looked
   * for again here.
   */
  private async stopOld(): Promise<void> {
    const now = Date.now();
    const due = (p: PendingPublish) =>
      p.status === 'failed' ||
      (isWaiting(p) && (p.retryCount >= MAX_RETRIES || now - p.createdAt > KEEP_TRYING_MS));
    const unasked = (p: PendingPublish) =>
      p.status === 'stopped' && !p.checked && !this.asked.has(p.id) && isCurrentlyOnline();
    const items = (await this.getMine()).filter((p) => !isRecipe(p) && (due(p) || unasked(p)));
    if (items.length === 0) return;
    if (isCurrentlyOnline()) items.forEach((p) => this.asked.add(p.id));

    const stopped: PendingPublish[] = [];
    const already: NDKEvent[] = [];
    await Promise.all(
      items.map(async (item) => {
        const { found, answered } = await this.lookFor(item);
        // Gone: signed out, removed or posted again meanwhile.
        if (get(userPublickey) !== item.pubkey || !(await this.getPublish(item.id))) return;
        if (found) {
          await this.sentItem(item, found);
          if (unsentType(item) === 'post') already.push(found);
          return;
        }
        const isNew = item.status !== 'stopped';
        const kept = await this.updatePublish({ ...item, status: 'stopped', checked: answered });
        if (kept && isNew) stopped.push(item);
      })
    );

    // One at a time is all a toast can show; the rows say the rest.
    if (stopped.length > 0) {
      showToast('info', stoppedCopy(stopped), TOAST_MS, { label: 'View', href: SCHEDULED_PATH });
    } else if (already.length > 0) {
      this.sayAlreadySent(already[0].id);
    }
  }

  private sayAlreadySent(eventId: string): void {
    showToast('info', ALREADY_SENT_COPY, TOAST_MS, { label: 'View', href: eventIdPath(eventId) });
  }

  /** Look for an item on the relays it would have gone to. */
  private async lookFor(item: PendingPublish): Promise<SentLookup> {
    const unknown = { found: null, answered: false };
    if (!isCurrentlyOnline()) return unknown;
    try {
      const { ndk, ensureNdkConnected } = await import('$lib/nostr');
      const { findSent } = await import('$lib/sentLookup');
      const ndkInstance = get(ndk);
      await ensureNdkConnected(5000);
      const event = await this.rebuild(item, ndkInstance);
      event.pubkey = item.pubkey ?? '';
      // As signing does: this adds hashtag and mention tags, so the id comes after it.
      await event.toNostrEvent();
      const urls = await this.relayUrlsFor(event, item.relayMode, ndkInstance);
      return await findSent(ndkInstance, event.id, urls);
    } catch (error) {
      console.warn('[PublishQueue] Could not look for a sent item:', error);
      return unknown;
    }
  }

  /**
   * Before posting a stopped item again: if a relay has it after all, take it out
   * of the queue and say so.
   */
  async wasSent(item: PendingPublish): Promise<boolean> {
    const { found } = await this.lookFor(item);
    if (!found) return false;
    await this.sentItem(item, found);
    this.sayAlreadySent(found.id);
    return true;
  }

  /** The cook removes an item. @returns false if it's being sent right now. */
  async discard(id: string): Promise<boolean> {
    const done = await this.withItem(id, async () => {
      await this.removePublish(id);
      return true;
    });
    return done ?? false;
  }

  /**
   * The account changed: delete what belongs to anyone else.
   * @returns how many of those hadn't been sent
   */
  async clearOthers(pubkey: string): Promise<number> {
    await this.cleanupStaleItems();
    const others = (await this.getAll()).filter((p) => p.pubkey !== pubkey);
    for (const { id } of others) await this.removePublish(id);
    return others.filter((p) => p.pubkey && isUnsent(p)).length;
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
        this.changed();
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
