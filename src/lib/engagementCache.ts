import { writable, type Writable, get } from 'svelte/store';
import { reactionUrl } from '$lib/customEmoji';
import type { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
import NDK, { NDKRelaySet, NDKRelayStatus } from '@nostr-dev-kit/ndk';
import { browser } from '$app/environment';
import { getEngagementCounts, batchFetchFromServerAPI } from './countQuery';

const RELAY_CONNECTED_STATUS = NDKRelayStatus?.CONNECTED ?? 5;
import { extractZapAmountSats } from './zapAmount';
import { getEngagementTargetId, engagementTargetsNote } from './engagementTarget';
import { raiseCount } from './engagementCounts';
import { mutedAuthors } from './mutedAuthors';
import { countsAccount } from './countsAccount';

// Aggregator relays that index zap receipts — LNURL providers publish kind:9735
// to these relays, which may not overlap with the app's default relay set.
const ZAP_AGGREGATOR_RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net'
];

/**
 * How long to wait on the author's relay list before subscribing anyway.
 * `relayListCache` answers instantly once warm, so this only bites on the
 * first note from a given author.
 */
const OUTBOX_LOOKUP_TIMEOUT_MS = 1500;

/**
 * Relays worth asking about a note's engagement, beyond our own.
 *
 * Reactions, reposts and replies are published by *other people* to
 * *their* relays, not ours. Querying only the app's default set means a
 * note from someone outside it reads as having no engagement at all —
 * a Damus user's note shows zero reactions here while their own client
 * shows a dozen, because the kind:7s only ever reached relay.damus.io.
 *
 * Two sources close most of that gap:
 * - the relays that actually delivered this note (`onRelays`), which is
 *   free and already known
 * - the author's NIP-65 write relays, where their audience is most
 *   likely to have replied
 */
async function engagementRelayHints(event: NDKEvent | undefined): Promise<string[]> {
  if (!event) return [];
  const hints = new Set<string>();

  // Relay lists are author-controlled and still contain plain `ws://`
  // entries. The app's connect-src policy rejects those, so a hint that
  // isn't wss:// costs a CSP violation and buys nothing.
  const addHint = (url: string | undefined) => {
    if (url && url.startsWith('wss://')) hints.add(url);
  };

  // The single relay that delivered the note is the surest place its
  // engagement lives, and `onRelays` can be empty for an event that came
  // through a one-off fetch rather than a subscription.
  try {
    addHint(event.relay?.url);
  } catch {
    // `relay` is a getter on some NDK versions; never fatal.
  }
  try {
    for (const relay of event.onRelays || []) {
      addHint(relay?.url);
    }
  } catch {
    // onRelays is a getter over subscription state; never fatal.
  }

  const pubkey = event.pubkey || event.author?.pubkey;
  if (pubkey) {
    try {
      const { getOutboxRelays } = await import('./relayListCache');
      const outbox = await Promise.race([
        getOutboxRelays(pubkey),
        new Promise<string[]>((resolve) =>
          setTimeout(() => resolve([]), OUTBOX_LOOKUP_TIMEOUT_MS)
        )
      ]);
      // Two is enough to find the author's audience without opening a
      // connection per relay in a long list.
      for (const url of (outbox || []).filter((u) => u?.startsWith('wss://')).slice(0, 2)) {
        addHint(url);
      }
    } catch {
      // No relay list published, or the lookup failed: defaults still apply.
    }
  }

  return [...hints];
}

// Individual zapper info
export interface Zapper {
  pubkey: string;
  amount: number; // in sats
  timestamp: number;
  /** Zap message (content of the kind-9734 zap request inside the
   * receipt's description tag). Undefined when the zap had no comment
   * or we couldn't parse the request. */
  comment?: string;
}

// Types for engagement data
export interface EngagementData {
  reactions: {
    count: number;
    userReacted: boolean;
    /** `url` is a custom emoji's picture (NIP-30). */
    groups: Array<{ emoji: string; count: number; userReacted: boolean; url?: string }>;
    userReactions: Set<string>;
  };
  comments: {
    count: number;
  };
  reposts: {
    count: number;
    userReposted: boolean;
  };
  zaps: {
    totalAmount: number;
    count: number;
    userZapped: boolean;
    topZappers: Zapper[]; // Top zappers sorted by amount (descending)
    /** Bumps to Date.now() each time the local user successfully sends a
     * zap on this event (via optimistic update). UI watches this to
     * trigger a sparkle/celebration animation on every zap — including
     * repeat zaps where `userZapped` is already true and wouldn't show
     * a transition. Undefined / 0 means "never zapped in this session". */
    lastSelfZapAt?: number;
  };
  loading: boolean;
  lastFetched: number;
}

interface CachedEngagement {
  reactions: { 
    count: number; 
    groups: Array<{ emoji: string; count: number; userReacted?: boolean; url?: string }>; 
    userReactions?: string[]; // Array of emojis user reacted with
  };
  comments: number;
  reposts: number;
  zaps: { 
    amount: number; 
    count: number;
    topZappers?: Zapper[]; // Top zappers
  };
  timestamp: number;
  /** Whose copy this is, and who they had muted (see MUTED PEOPLE). */
  account: string;
  mutes: string;
}

// Store for engagement data per event
const engagementStores = new Map<string, Writable<EngagementData>>();
const activeSubscriptions = new Map<string, NDKSubscription[]>();
const processedEventIds = new Map<string, Set<string>>();
// Track (pubkey, emoji) pairs per target event to deduplicate reactions
const processedReactionPairs = new Map<string, Set<string>>();
// Track events that are being counted via subscription (to avoid NIP-45 race condition)
const subscriptionCountingInProgress = new Set<string>();
// Track optimistic zap updates to prevent double-counting when real zap arrives
const optimisticZaps = new Map<string, { amountMillisats: number; timestamp: number; userPubkey: string }>();
// Track optimistic reaction updates to prevent double-counting when real reaction arrives
const optimisticReactions = new Map<string, { emoji: string; timestamp: number; userPubkey: string }>();
// Track optimistic repost updates to prevent double-counting when relay echoes our kind-6 back.
// Keyed by `${targetEventId}:${userPubkey}` — NIP-18 is one-per-user-per-target so no emoji
// distinction is needed.
const optimisticReposts = new Map<string, { timestamp: number }>();
// Preserve server batch API counts as a floor until the batch subscription finalizes,
// so resetting counts before subscription counting doesn't lose server counts on timeout
// or incomplete relay delivery.
const serverCountFloors = new Map<
  string,
  { reactions: number | null; comments: number | null; reposts: number | null; zaps: number | null }
>();

const CACHE_KEY_PREFIX = 'engagement_';
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours - persist across page reloads
const MAX_CACHED_ENGAGEMENT_ENTRIES = 200;
const PRUNE_CHECK_INTERVAL_WRITES = 25;
let cacheWritesSincePrune = 0;

// ═══════════════════════════════════════════════════════════════
// PERSISTENT SUBSCRIPTION MANAGER
// Keep subscriptions alive for real-time engagement updates
// ═══════════════════════════════════════════════════════════════

const persistentSubscriptions = new Map<string, { sub: NDKSubscription; lastActivity: number; createdAt: number }>();

/**
 * One in-flight `fetchEngagement` per note.
 *
 * A note's action bar mounts several components at once — comment count,
 * repost, zaps, reaction pills — and each asks for engagement. The guard
 * that reuses an existing subscription can only see subscriptions that
 * have already been registered, and registration happens after several
 * awaits (relay pre-connect, relay-list lookup). Every one of those
 * callers therefore got past the guard and opened its own subscription
 * for the same note, and only the last to register stayed live.
 *
 * Events delivered to the superseded subscriptions were then discarded
 * as stale, which is how a note with seven reactions displayed none:
 * against a real thread, two thirds of arriving reactions and replies
 * were being thrown away. Collapsing concurrent callers onto one promise
 * means one subscription per note, and nothing to discard.
 */
const inFlightFetches = new Map<string, Promise<void>>();

// Bumped by cleanupEngagement (per note) and clearAllEngagementCaches (all
// notes). A fetch that was still awaiting relay hints or connects when its
// note was torn down compares its token afterwards and stops, rather than
// opening a subscription and rebuilding state for a note nobody renders.
const fetchEpochs = new Map<string, number>();
let globalFetchEpoch = 0;

function fetchEpochToken(eventId: string): string {
  return `${globalFetchEpoch}:${fetchEpochs.get(eventId) ?? 0}`;
}
const SUBSCRIPTION_IDLE_TIMEOUT = 5 * 60 * 1000; // 5 minutes - close idle subscriptions
// A young persistent subscription is reused even without zap-amount data.
// Five-plus components call fetchEngagement per note on mount, and most
// notes have no zaps at all — refreshing the subscription on every call
// (the old behavior) meant several stop+re-REQ cycles per note across
// every relay, re-delivering and re-deduping the note's whole engagement
// history each time.
const SUBSCRIPTION_REFRESH_INTERVAL = 60 * 1000;
let subscriptionCleanupInterval: ReturnType<typeof setInterval> | null = null;

// Start cleanup interval for idle subscriptions
function startSubscriptionCleanup(): void {
  if (subscriptionCleanupInterval) return;
  
  subscriptionCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [eventId, { sub, lastActivity }] of persistentSubscriptions) {
      if (now - lastActivity > SUBSCRIPTION_IDLE_TIMEOUT) {
        console.debug('[Engagement] Closing idle subscription for', eventId);
        sub.stop();
        persistentSubscriptions.delete(eventId);
      }
    }
  }, 60 * 1000); // Check every minute
}

// Mark subscription as active (called when data is accessed)
export function touchEngagementSubscription(eventId: string): void {
  const entry = persistentSubscriptions.get(eventId);
  if (entry) {
    entry.lastActivity = Date.now();
  }
}

// Get subscription count for monitoring
export function getActiveSubscriptionCount(): number {
  return persistentSubscriptions.size;
}

function getDefaultEngagement(): EngagementData {
  return {
    reactions: {
      count: 0,
      userReacted: false,
      groups: [],
      userReactions: new Set()
    },
    comments: { count: 0 },
    reposts: { count: 0, userReposted: false },
    zaps: { totalAmount: 0, count: 0, userZapped: false, topZappers: [] },
    loading: true,
    lastFetched: 0
  };
}

// Load from localStorage cache
function loadFromCache(eventId: string): CachedEngagement | null {
  if (!browser) return null;
  
  try {
    const cached = localStorage.getItem(CACHE_KEY_PREFIX + eventId);
    if (!cached) return null;
    
    const data = JSON.parse(cached) as CachedEngagement;
    
    // Check if cache is still valid
    if (Date.now() - data.timestamp > CACHE_TTL) {
      localStorage.removeItem(CACHE_KEY_PREFIX + eventId);
      return null;
    }

    // Another account's: it leaves out who they muted and marks what they reacted with.
    if (data.account !== account) return null;

    return data;
  } catch {
    return null;
  }
}

function pruneEngagementLocalStorage(maxEntries = MAX_CACHED_ENGAGEMENT_ENTRIES): void {
  if (!browser) return;
  try {
    const now = Date.now();
    const entries: Array<{ key: string; timestamp: number }> = [];
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(CACHE_KEY_PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { timestamp?: number };
        const ts = typeof parsed.timestamp === 'number' ? parsed.timestamp : 0;
        if (now - ts > CACHE_TTL) {
          localStorage.removeItem(key);
        } else {
          entries.push({ key, timestamp: ts });
        }
      } catch {
        localStorage.removeItem(key);
      }
    }
    if (entries.length > maxEntries) {
      entries.sort((a, b) => a.timestamp - b.timestamp);
      const excess = entries.length - maxEntries;
      for (let i = 0; i < excess; i++) {
        localStorage.removeItem(entries[i].key);
      }
    }
  } catch {
    // Non-fatal
  }
}

// Save to localStorage cache
function saveToCache(eventId: string, engagement: EngagementData): void {
  if (!browser) return;
  
  const data: CachedEngagement = {
    reactions: {
      count: engagement.reactions.count,
      groups: engagement.reactions.groups.map(g => ({ 
        emoji: g.emoji, 
        count: g.count,
        userReacted: g.userReacted,
        ...(g.url ? { url: g.url } : {})
      })),
      userReactions: Array.from(engagement.reactions.userReactions) // Store as array for JSON
    },
    comments: engagement.comments.count,
    reposts: engagement.reposts.count,
    zaps: { 
      amount: engagement.zaps.totalAmount, 
      count: engagement.zaps.count,
      topZappers: engagement.zaps.topZappers // Include top zappers in cache
    },
    timestamp: Date.now(),
    account,
    mutes: mutesKey
  };

  const serialized = JSON.stringify(data);
  try {
    localStorage.setItem(CACHE_KEY_PREFIX + eventId, serialized);
    cacheWritesSincePrune += 1;
    if (cacheWritesSincePrune >= PRUNE_CHECK_INTERVAL_WRITES) {
      cacheWritesSincePrune = 0;
      pruneEngagementLocalStorage();
    }
  } catch {
    // Storage quota exceeded: evict older engagement entries and retry once
    cacheWritesSincePrune = 0;
    pruneEngagementLocalStorage(Math.floor(MAX_CACHED_ENGAGEMENT_ENTRIES / 2));
    try {
      localStorage.setItem(CACHE_KEY_PREFIX + eventId, serialized);
    } catch {
      // Still full or unavailable - silently fail
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// MUTED PEOPLE
// Their reactions and reposts are not counted or shown; their zaps still
// count. Who did what is kept per note, the reader included, so that muting
// or unmuting someone, or another account signing in, changes the notes on
// screen, and so that relay totals, which come without names, can leave out
// the ones we know about.
// ═══════════════════════════════════════════════════════════════

interface Contribution {
  emojis: string[];
  reposts: number;
  zapped: boolean;
  /** Left out of the numbers on screen: muted, and not the reader. */
  hidden: boolean;
}
const contributions = new Map<string, Map<string, Contribution>>();
let muted: ReadonlySet<string> = new Set();
/** Tells two mute lists apart, short enough to keep with every saved copy. */
let mutesKey = keyOf(muted);
/** Who is reading now. Requests outlive an account, so what comes in is always judged by this. */
let account = '';
const isHidden = (pubkey: string) => pubkey !== account && muted.has(pubkey);

function keyOf(pubkeys: ReadonlySet<string>): string {
  let hash = 0;
  for (const c of [...pubkeys].sort().join()) hash = (hash * 31 + c.charCodeAt(0)) | 0;
  return `${pubkeys.size}:${hash}`;
}

/** Count this note again at the next chance, however recent its numbers are. */
const recount = (s: EngagementData): EngagementData => ({ ...s, lastFetched: 0 });

function contributionOf(targetEventId: string, pubkey: string): Contribution {
  let people = contributions.get(targetEventId);
  if (!people) contributions.set(targetEventId, (people = new Map()));
  let one = people.get(pubkey);
  if (!one) people.set(pubkey, (one = { emojis: [], reposts: 0, zapped: false, hidden: isHidden(pubkey) }));
  return one;
}

/** A relay total without the muted people in it that we know of. */
function withoutMutedPeople(
  targetEventId: string,
  kind: 'reactions' | 'reposts',
  total: number | null
): number | null {
  if (total === null) return null;
  let hidden = 0;
  for (const one of contributions.get(targetEventId)?.values() ?? []) {
    if (one.hidden) hidden += kind === 'reactions' ? one.emojis.length : one.reposts;
  }
  return Math.max(0, total - hidden);
}

/** Reactions and reposts of the people we know of, for a note whose count starts over. */
function knownSoFar(targetEventId: string): Pick<EngagementData, 'reactions' | 'reposts'> {
  const known = getDefaultEngagement();
  for (const [pubkey, one] of contributions.get(targetEventId) ?? []) {
    if (one.hidden) continue;
    for (const emoji of one.emojis) addReaction(known, targetEventId, emoji, pubkey === account);
    known.reposts.count += one.reposts;
    if (pubkey === account && one.reposts > 0) known.reposts.userReposted = true;
  }
  return known;
}

/** Take people off the numbers, or put them back, after the mutes or the account changed. */
function applyHidden(): void {
  for (const [eventId, people] of contributions) {
    const changed = [...people].filter(([pubkey, one]) => one.hidden !== isHidden(pubkey));
    for (const [, one] of changed) one.hidden = !one.hidden;
    const store = engagementStores.get(eventId);
    if (changed.length === 0 || !store) continue;
    store.update((s) => {
      let groups = s.reactions.groups.map((g) => ({ ...g }));
      let reactions = s.reactions.count;
      let reposts = s.reposts.count;
      for (const [pubkey, one] of changed) {
        const by = one.hidden ? -1 : 1;
        for (const emoji of one.emojis) {
          const group = groups.find((g) => g.emoji === emoji);
          if (group) group.count += by;
          else if (by > 0) groups.push({ emoji, count: 1, userReacted: pubkey === account, ...pictureOf(eventId, emoji) });
        }
        reactions += by * one.emojis.length;
        reposts += by * one.reposts;
      }
      groups = groups.filter((g) => g.count > 0).sort((a, b) => b.count - a.count);
      const updated = {
        ...s,
        reactions: { ...s.reactions, groups, count: Math.max(0, reactions) },
        reposts: { ...s.reposts, count: Math.max(0, reposts) }
      };
      saveToCache(eventId, updated);
      return updated;
    });
  }
}

mutedAuthors.subscribe((next) => {
  muted = next;
  const key = keyOf(next);
  if (key === mutesKey) return;
  mutesKey = key;
  // A saved copy, or a note that left the screen: its people aren't known, so it can't be corrected.
  for (const [eventId, store] of engagementStores)
    if (!processedEventIds.has(eventId)) store.update(recount);
  applyHidden();
});

// Signing out clears everything (clearAllEngagementCaches). This is for the other ways an account
// changes on an open page: signing in, or a sign-in that couldn't be restored. Open notes keep
// their counts and their subscriptions; only what "you" did changes hands.
countsAccount.subscribe((next) => {
  if (next === account) return;
  account = next;
  for (const [eventId, store] of engagementStores) {
    // Zaps sent while signed out are kept under '': they are nobody's.
    const mine = account ? contributions.get(eventId)?.get(account) : undefined;
    const userReactions = new Set(mine?.emojis);
    store.update((s) => ({
      ...recount(s),
      reactions: {
        ...s.reactions,
        userReacted: userReactions.size > 0,
        userReactions,
        groups: s.reactions.groups.map((g) => ({ ...g, userReacted: userReactions.has(g.emoji) }))
      },
      reposts: { ...s.reposts, userReposted: (mine?.reposts ?? 0) > 0 },
      zaps: { ...s.zaps, userZapped: mine?.zapped ?? false }
    }));
  }
  applyHidden();
});

// ═══════════════════════════════════════════════════════════════
// EVENT BATCHING
// Applying one store.update per incoming engagement event (plus a
// synchronous localStorage write per event) stalls the main thread
// during a busy note's initial EOSE burst — hundreds of historical
// reactions/zaps arrive back-to-back. Events are queued per target id
// and applied in a single update per flush cycle instead. Per-id
// dedup still happens at enqueue time; ordering within an id is
// arrival order — both exactly as before batching.
//
// Two flush modes share one code path so a note never pays for two
// back-to-back store updates + cache writes:
// - periodic: the ~250ms timer applies whatever is queued for each
//   dirty note (one update + one cache write per dirty note, nothing
//   for notes with an empty queue). Browser scheduling can delay the
//   timer beyond 250ms; the interval is approximate.
// - complete: EOSE or the timeout fallback applies anything still
//   queued AND finalizes the note (reaction-count reconciliation,
//   loading=false, lastFetched, counting flag cleared) in that same
//   update, then persists once with a fresh cache timestamp — even
//   when a periodic flush already emptied the queue.
// ═══════════════════════════════════════════════════════════════

const ENGAGEMENT_FLUSH_MS = 250;
const pendingEngagementEvents = new Map<string, NDKEvent[]>();
let engagementFlushTimer: ReturnType<typeof setTimeout> | null = null;

// Fetch generations: every subscription started for a note gets a token;
// completion callbacks (EOSE / timeout) only finalize if their token is
// still the note's current one. cleanupEngagement and
// clearAllEngagementCaches invalidate the token, so an old callback can
// neither recreate a torn-down store nor mark a replacement subscription
// complete before it has actually finished counting.
const fetchGenerations = new Map<string, number>();
let fetchGenerationCounter = 0;

function beginFetchGeneration(targetEventId: string): number {
  const generation = ++fetchGenerationCounter;
  fetchGenerations.set(targetEventId, generation);
  return generation;
}

function applyEngagementEvent(
  data: EngagementData,
  event: NDKEvent,
  targetEventId: string
): void {
  switch (event.kind) {
    case 7: // Reaction
      processReaction(data, event, targetEventId);
      break;
    case 6: // Repost
      processRepost(data, event, targetEventId);
      break;
    case 9735: // Zap
      processZap(data, event, targetEventId);
      break;
    case 1: // Comment
      // Only count as comment when this note is the reply's effective
      // NIP-10 target — a reply to a reply also carries the root and any
      // intermediary e-tags, and must not inflate their comment counts.
      if (engagementTargetsNote(event.tags, event.kind, targetEventId)) {
        data.comments.count++;
      }
      break;
  }
}

function queueEngagementEvent(targetEventId: string, event: NDKEvent): void {
  const queued = pendingEngagementEvents.get(targetEventId);
  if (queued) queued.push(event);
  else pendingEngagementEvents.set(targetEventId, [event]);
  if (engagementFlushTimer === null) {
    engagementFlushTimer = setTimeout(flushAllEngagementEvents, ENGAGEMENT_FLUSH_MS);
  }
}

/**
 * Apply everything queued for one note in a single store update with a
 * single cache write. In 'complete' mode the same update also finalizes
 * the note (see the section comment above); the update and write happen
 * even if the queue is already empty. In 'periodic' mode an empty queue
 * is a no-op.
 */
function flushEngagementEvents(targetEventId: string, mode: 'periodic' | 'complete' = 'periodic'): void {
  const queued = pendingEngagementEvents.get(targetEventId);
  if (queued) pendingEngagementEvents.delete(targetEventId);
  if (mode === 'periodic' && !queued) return;

  if (mode === 'complete') {
    // Initial count is complete: NIP-45 counts may apply again.
    subscriptionCountingInProgress.delete(targetEventId);
  }

  // Never recreate a store here: the note may have been torn down
  // (cleanupEngagement / clearAllEngagementCaches) while events sat in
  // the queue or while a completion timer was pending.
  const store = engagementStores.get(targetEventId);
  if (!store) return;

  store.update(s => {
    const updated = { ...s };
    for (const event of queued ?? []) applyEngagementEvent(updated, event, targetEventId);
    if (mode === 'complete') {
      // Recalculate reaction count from groups to ensure accuracy
      const sumOfGroups = updated.reactions.groups.reduce((sum, g) => sum + g.count, 0);
      if (sumOfGroups > 0 && sumOfGroups !== updated.reactions.count) {
        updated.reactions.count = sumOfGroups;
      }
      // Preserve any server-confirmed count floor from batchFetchEngagement
      // so incomplete relay delivery or a batch timeout cannot drop counts below
      // what the server API already confirmed.
      const floor = serverCountFloors.get(targetEventId);
      if (floor) {
        serverCountFloors.delete(targetEventId);
        updated.reactions.count = raiseCount(
          updated.reactions.count,
          withoutMutedPeople(targetEventId, 'reactions', floor.reactions)
        );
        updated.comments.count = raiseCount(updated.comments.count, floor.comments);
        updated.reposts.count = raiseCount(
          updated.reposts.count,
          withoutMutedPeople(targetEventId, 'reposts', floor.reposts)
        );
        updated.zaps.count = raiseCount(updated.zaps.count, floor.zaps);
      }
      updated.loading = false;
      updated.lastFetched = Date.now();
    }
    saveToCache(targetEventId, updated);
    return updated;
  });
}

/**
 * Finalize a note for the subscription identified by `generation`. A
 * stale generation (the note was cleaned up, all caches were cleared, or
 * a newer subscription replaced this one) is ignored entirely.
 */
function completeEngagementFetch(targetEventId: string, generation: number): void {
  if (fetchGenerations.get(targetEventId) !== generation) return;
  flushEngagementEvents(targetEventId, 'complete');
}

function flushAllEngagementEvents(): void {
  engagementFlushTimer = null;
  for (const id of [...pendingEngagementEvents.keys()]) {
    flushEngagementEvents(id, 'periodic');
  }
}

// Get or create engagement store for an event
export function getEngagementStore(eventId: string): Writable<EngagementData> {
  if (!engagementStores.has(eventId)) {
    const store = writable<EngagementData>(getDefaultEngagement());
    engagementStores.set(eventId, store);
    
    // Try to load from cache immediately - instant load from prior session
    const cached = loadFromCache(eventId);
    if (cached) {
      store.update(s => ({
        ...s,
        reactions: {
          ...s.reactions,
          count: cached.reactions.count,
          groups: cached.reactions.groups.map(g => ({ 
            emoji: g.emoji, 
            count: g.count, 
            userReacted: g.userReacted || false,
            ...(g.url ? { url: g.url } : {})
          })),
          userReactions: cached.reactions.userReactions 
            ? new Set(cached.reactions.userReactions) 
            : new Set(),
          userReacted: cached.reactions.userReactions ? cached.reactions.userReactions.length > 0 : false
        },
        comments: { count: cached.comments },
        reposts: { count: cached.reposts, userReposted: false },
        zaps: { 
          totalAmount: cached.zaps.amount, 
          count: cached.zaps.count, 
          userZapped: false,
          topZappers: cached.zaps.topZappers || []
        },
        loading: false, // Show cached data immediately - no loading state
        // Other mutes than now: show it, but count again.
        lastFetched: cached.mutes === mutesKey ? cached.timestamp : 0
      }));
    }
  }
  
  return engagementStores.get(eventId)!;
}

// Fetch engagement data from network
// Uses NIP-45 COUNT queries first for speed, then falls back to full event fetch
// `userPublickey` plays no part in what counts as "you": that is always `account`,
// because the answers may come in after another account took over.
export async function fetchEngagement(
  ndk: NDK,
  target: NDKEvent | string,
  userPublickey: string
): Promise<void> {
  const id = typeof target === 'string' ? target : target?.id;
  if (!id || !ndk) return;

  const existing = inFlightFetches.get(id);
  if (existing) return existing;

  const run = runFetchEngagement(ndk, target, userPublickey).finally(() => {
    // Only clear our own entry: cleanup may have dropped it already and a
    // newer fetch may have taken the slot.
    if (inFlightFetches.get(id) === run) inFlightFetches.delete(id);
  });
  inFlightFetches.set(id, run);
  return run;
}

async function runFetchEngagement(
  ndk: NDK,
  target: NDKEvent | string,
  userPublickey: string
): Promise<void> {
  // Callers that hold the event should pass it: the event knows which
  // relays carried it and who wrote it, which is what makes the
  // engagement query reach the relays the reactions are actually on.
  // An id alone still works, on our default relays only.
  const eventId = typeof target === 'string' ? target : target?.id;
  const hintSource = typeof target === 'string' ? undefined : target;
  if (!eventId || !ndk) return;
  
  const store = getEngagementStore(eventId);
  const currentData = get(store);
  
  // If we have very fresh data (< 30 seconds) and we already got EOSE, skip refetch
  // This prevents redundant fetches while still allowing updates from subscriptions
  const isVeryFresh = currentData.lastFetched && Date.now() - currentData.lastFetched < 30 * 1000;
  const hasCompletedLoad = !currentData.loading && currentData.lastFetched > 0;
  if (isVeryFresh && hasCompletedLoad) {
    // Data is fresh and already loaded - subscription will handle updates
    return;
  }
  
  // Reuse an active persistent subscription before kicking off any network work
  // (including /api/counts fast-path requests).
  const existingPersistent = persistentSubscriptions.get(eventId);
  const hasAmountData = currentData.zaps.totalAmount > 0 || currentData.zaps.topZappers.length > 0;
  const subIsYoung =
    existingPersistent !== undefined && Date.now() - existingPersistent.createdAt < SUBSCRIPTION_REFRESH_INTERVAL;

  if (existingPersistent && (hasAmountData || subIsYoung)) {
    // Reuse: we already have amount data (a refresh would find nothing
    // more), or the subscription is young enough that the zap aggregator
    // relays have had a fair chance already.
    existingPersistent.lastActivity = Date.now();
    store.update(s => ({ ...s, loading: false }));
    return;
  }

  // Set loading state if not already set
  if (!currentData.loading) {
    store.update(s => ({ ...s, loading: true }));
  }
  
  // FAST PATH: Try server API first (has batching), then NIP-45 COUNT as fallback
  // Server API is much faster for multiple events
  getEngagementCounts(eventId, { timeout: 2000, skipApi: false }).then(counts => {
    // Skip if subscription is actively counting (avoid race condition)
    if (subscriptionCountingInProgress.has(eventId)) {
      console.debug('[Engagement] Skipping NIP-45 counts - subscription counting in progress for', eventId);
      return;
    }
    
    if (counts) {
      store.update(s => {
        // A COUNT is only ever a partial view: it answers for the handful
        // of relays that were asked, and a relay that never saw the
        // reaction honestly answers zero. Letting that zero overwrite a
        // number the subscription already found is how a note with real
        // engagement ends up displaying none, so counts are only ever
        // raised here, never lowered.
        const updated = { ...s };
        let hasAnyCounts = false;

        const fold = (current: number, counted: number | null): number => {
          if (counted !== null) hasAnyCounts = true;
          return raiseCount(current, counted);
        };

        updated.reactions.count = fold(
          updated.reactions.count,
          withoutMutedPeople(eventId, 'reactions', counts.reactions)
        );
        updated.comments.count = fold(updated.comments.count, counts.comments);
        updated.reposts.count = fold(
          updated.reposts.count,
          withoutMutedPeople(eventId, 'reposts', counts.reposts)
        );
        updated.zaps.count = fold(updated.zaps.count, counts.zaps);
        
        // Mark as loaded if we got counts (even if 0 - that's valid data)
        if (hasAnyCounts) {
          updated.loading = false;
          updated.lastFetched = Date.now();
          // Save to cache immediately with fresh counts
          saveToCache(eventId, updated);
        }
        return updated;
      });
    }
  }).catch((err) => {
    // NIP-45 failed - log for debugging but continue with subscription
    console.debug('[Engagement] NIP-45 COUNT failed for', eventId, err);
  });

  // If we have a stale subscription but still no amount data, close it
  // and create a fresh one.
  // Note: we intentionally do NOT wipe processedEventIds / processedReactionPairs
  // here — those dedup Sets must persist across sub close+reopen so any
  // events the prior sub already counted aren't re-counted by the new sub
  // when the relay redelivers them (F5-B feed-comment double-count bug).
  // The Sets are only evicted by `cleanupEngagement(eventId)` when the
  // event goes off-screen.
  if (existingPersistent && !hasAmountData) {
    console.debug('[Engagement] Stale subscription with no amount data, refreshing for', eventId);
    existingPersistent.sub.stop();
    persistentSubscriptions.delete(eventId);
  }

  // Initialize processed event tracking — init-if-absent, never wipe.
  // Multiple components (NoteTotalComments, NoteTotalLikes/ReactionTrigger,
  // NoteTotalZaps, NoteRepost, ReactionPills) all call fetchEngagement for
  // the same eventId on mount. Wiping the Set on every call caused each
  // component's resulting subscription to treat already-counted events as
  // new — producing the F5-B fingerprint of one event yielding 5+ counts.
  // Sharing a single Set across all callers is the correct pattern for
  // cross-sub dedup.
  //
  // The Set lifetime is bound to the count state that was accumulated
  // against it: if we created the Set this call, counts are still at
  // zero (or cached / API-fast-path values) and the subscription should
  // count up from there. If the Set already existed from a prior call,
  // the count state it produced is already in `store` — wiping counts
  // while preserving the Set would cause the sub to dedup historical
  // events (they're in the Set) without ever re-counting them, leaving
  // counts stuck at 0.
  const isFirstInit = !processedEventIds.has(eventId);
  if (isFirstInit) {
    processedEventIds.set(eventId, new Set());
  }
  if (!processedReactionPairs.has(eventId)) {
    processedReactionPairs.set(eventId, new Set());
  }

  // Stop any old-style subscriptions
  const existingSubs = activeSubscriptions.get(eventId);
  if (existingSubs) {
    existingSubs.forEach(sub => sub.stop());
    activeSubscriptions.delete(eventId);
  }

  // Count-reset is only safe when starting fresh. On re-entry (Set
  // already populated), leave the accumulated counts in place — the
  // subscription will dedup historical events and only increment for
  // genuinely new arrivals, which is the correct behavior.
  // Pending optimistic zap updates are re-applied on both paths so
  // they aren't wiped during re-fetch.
  let pendingOptimisticAmount = 0;
  let pendingOptimisticCount = 0;
  const pendingOptimisticZappers: Array<{ pubkey: string; amount: number; timestamp: number }> = [];
  for (const [key, zap] of optimisticZaps.entries()) {
    if (key.startsWith(`${eventId}:`)) {
      // totalAmount is stored in millisats; topZappers.amount is sats
      const zapSats = Math.floor(zap.amountMillisats / 1000);
      pendingOptimisticAmount += zap.amountMillisats;
      pendingOptimisticCount++;
      const existingZapper = pendingOptimisticZappers.find(z => z.pubkey === zap.userPubkey);
      if (existingZapper) {
        existingZapper.amount += zapSats;
      } else {
        pendingOptimisticZappers.push({
          pubkey: zap.userPubkey,
          amount: zapSats,
          timestamp: Math.floor(zap.timestamp / 1000)
        });
      }
    }
  }
  if (isFirstInit) {
    store.update(s => ({
      ...s,
      ...knownSoFar(eventId),
      comments: { count: 0 },
      zaps: {
        ...s.zaps,
        count: pendingOptimisticCount,
        totalAmount: pendingOptimisticAmount,
        topZappers: pendingOptimisticZappers,
        userZapped: s.zaps.userZapped || pendingOptimisticZappers.some(z => z.pubkey === account)
      },
      loading: true
    }));
  } else {
    // Re-entry: preserve counts already produced against this Set;
    // just mark loading so UI knows a refresh is in flight, and top
    // up the optimistic-zap state.
    store.update(s => ({
      ...s,
      zaps: {
        ...s.zaps,
        count: Math.max(s.zaps.count, pendingOptimisticCount),
        totalAmount: Math.max(s.zaps.totalAmount, pendingOptimisticAmount),
        topZappers: pendingOptimisticZappers.length > 0 ? pendingOptimisticZappers : s.zaps.topZappers,
        userZapped: s.zaps.userZapped || pendingOptimisticZappers.some(z => z.pubkey === account)
      },
      loading: true
    }));
  }
  
  // Mark that subscription counting is in progress (prevents NIP-45 race condition)
  subscriptionCountingInProgress.add(eventId);
  // This call's completion token (see fetchGenerations).
  const generation = beginFetchGeneration(eventId);
  
  // Create persistent subscription for all engagement types
  const filter = {
    kinds: [7, 6, 9735, 1],
    '#e': [eventId]
  };

  let eoseReceived = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const epochToken = fetchEpochToken(eventId);
  const hintRelays = await engagementRelayHints(hintSource);

  // Pre-connect aggregator and hint relays before subscribing.
  // NDKRelaySet.fromRelayUrls creates temporary relays that connect asynchronously,
  // so the subscription's initial REQ can miss them. By explicitly connecting first,
  // we ensure the REQ reaches those relays on the first try.
  await Promise.all(
    [...ZAP_AGGREGATOR_RELAYS, ...hintRelays].map(async (url) => {
      try {
        const relay = ndk.pool.getRelay(url, true, true);
        if ((relay.connectivity?.status ?? 0) < RELAY_CONNECTED_STATUS) {
          await relay.connect();
        }
      } catch {
        // Non-fatal: subscription still works with other relays
      }
    })
  );

  // The note may have been cleaned up (or every cache cleared) while the
  // lookups above were pending; resuming would recreate what was torn down.
  if (fetchEpochToken(eventId) !== epochToken) return;

  // Build relay set: NDK's connected relays + zap aggregators + the
  // relays this note came from and its author writes to.
  const relaySet = NDKRelaySet.fromRelayUrls(
    [...(ndk.explicitRelayUrls || []), ...ZAP_AGGREGATOR_RELAYS, ...hintRelays],
    ndk,
    true // addConnectedRelays
  );

  try {
    // Start subscription cleanup manager
    startSubscriptionCleanup();

    // Create persistent subscription (stays open for real-time updates)
    // `groupable: false` is load-bearing, not a tuning knob.
    //
    // NDK merges subscriptions created within its grouping window when
    // they share a filter fingerprint. Every note on a thread page asks
    // for engagement with the same shape — same kinds, same `#e` tag —
    // so a thread of eleven notes became one REQ carrying eleven `#e`
    // values, and the relay truncated the merged result. Each note then
    // saw a fraction of its own engagement: measured against jb55's
    // noteguard thread, NDK delivered 1 of 7 reactions where a raw
    // socket with the identical filter returned all 7.
    //
    // One REQ per note costs more requests and gets complete answers.
    const sub = ndk.subscribe(filter, { closeOnEose: false, groupable: false }, relaySet);
    
    // Register in persistent subscriptions map
    persistentSubscriptions.set(eventId, { sub, lastActivity: Date.now(), createdAt: Date.now() });
    
    sub.on('event', (event: NDKEvent) => {
      // A subscription that cleanupEngagement stopped, or that a newer
      // fetch replaced, must not feed events into the replacement's
      // counts. The shared dedup Set is looked up live for the same
      // reason (cleanup evicts it; the replacement recreates it).
      if (persistentSubscriptions.get(eventId)?.sub !== sub) return;
      const processed = processedEventIds.get(eventId);
      if (!processed || !event.id || processed.has(event.id)) return;
      processed.add(event.id);

      // Mark subscription as active on new events
      touchEngagementSubscription(eventId);

      // The '#e' filter matches events that mention eventId in ANY e-tag
      // position. Clients that publish reactions/zaps with full thread
      // context ([root, intermediary, target]) would otherwise be counted
      // as engaging with every note they mention — only count events whose
      // effective NIP-10 target is this note.
      if (!engagementTargetsNote(event.tags, event.kind, eventId)) return;

      queueEngagementEvent(eventId, event);
    });

    // EOSE and the timeout fallback finalize through the same path
    // exactly once per subscription: queued events are applied, counts
    // reconciled, loading cleared and the result persisted in a single
    // store update + cache write (see flushEngagementEvents).
    sub.on('eose', () => {
      if (eoseReceived) return;
      eoseReceived = true;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      completeEngagementFetch(eventId, generation);
      console.debug('[Engagement] EOSE received, subscription stays open for', eventId);
    });
    
    // Timeout fallback - mark as loaded after timeout even if EOSE didn't arrive
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      if (eoseReceived) return;
      eoseReceived = true;
      completeEngagementFetch(eventId, generation);
    }, 5000);
    
    // Also keep in activeSubscriptions for backward compatibility
    activeSubscriptions.set(eventId, [sub]);
    
  } catch (error) {
    console.error('Error fetching engagement:', error);
    store.update(s => ({ ...s, loading: false }));
  }
}

/**
 * The emoji key a kind-7 content is stored under ('+' → ❤️, '-' → 👎), or
 * null for a custom :shortcode: its own tags have no picture for.
 */
export function reactionEmoji(rawContent: string, tags?: string[][]): string | null {
  const content = rawContent.trim() || '+';
  if (content === '+') return '❤️';
  if (content === '-') return '👎';
  if (content.startsWith(':') && content.endsWith(':') && !reactionUrl(content, tags)) return null;
  return content;
}

const OWN_REACTIONS_TIMEOUT_MS = 5000;

/**
 * Load one account's own reactions to an event and mark them in its store,
 * awaiting the relays' answer — the resume path after a fresh sign-in, which
 * must not publish a reaction the account already left from another device.
 * fetchEngagement can't serve this: it skips data under 30 s old and reuses
 * live subscriptions whose callbacks captured the signed-out pubkey, and it
 * never waits for their results.
 *
 * Only the "you reacted" flags change: these reactions are already in the
 * counts (or arrive through the subscription, deduped by pubkey:emoji). A
 * relay set that doesn't answer within the timeout leaves the flags as they
 * were — the reaction may then duplicate, which is the lesser failure.
 */
export async function loadOwnReactions(
  ndk: NDK,
  eventId: string,
  pubkey: string
): Promise<Set<string>> {
  const mine = new Set<string>();
  if (!ndk || !eventId || !pubkey) return mine;
  const askedFor = account;
  let events: Set<NDKEvent>;
  try {
    events = await Promise.race([
      ndk.fetchEvents({ kinds: [7], authors: [pubkey], '#e': [eventId] }),
      new Promise<Set<NDKEvent>>((resolve) =>
        setTimeout(() => resolve(new Set()), OWN_REACTIONS_TIMEOUT_MS)
      )
    ]);
  } catch {
    return mine;
  }
  for (const event of events) {
    if (event.pubkey !== pubkey) continue;
    // Same rule as the subscription: only reactions whose NIP-10 target
    // is this note, not ones that merely mention it in thread context.
    if (!engagementTargetsNote(event.tags, event.kind, eventId)) continue;
    const emoji = reactionEmoji(event.content, event.tags);
    if (!emoji) continue;
    mine.add(emoji);
    rememberPicture(eventId, emoji, reactionUrl(event.content, event.tags));
  }
  if (mine.size > 0 && account === askedFor) {
    getEngagementStore(eventId).update((s) => {
      const updated = { ...s };
      updated.reactions.userReacted = true;
      for (const emoji of mine) {
        updated.reactions.userReactions.add(emoji);
        const group = updated.reactions.groups.find((g) => g.emoji === emoji);
        if (group) group.userReacted = true;
      }
      return updated;
    });
  }
  return mine;
}

/** Custom emoji reactions' pictures, by note and `:shortcode:`. The first one seen has the name. */
const pictures = new Map<string, Map<string, string>>();
export const reactionPicture = (eventId: string, emoji: string) => pictures.get(eventId)?.get(emoji);
function pictureOf(eventId: string, emoji: string): { url?: string } {
  const url = reactionPicture(eventId, emoji);
  return url ? { url } : {};
}
function rememberPicture(eventId: string, emoji: string, url: string | undefined): void {
  if (!url || reactionPicture(eventId, emoji)) return;
  if (!pictures.has(eventId)) pictures.set(eventId, new Map());
  pictures.get(eventId)!.set(emoji, url);
}

function addReaction(data: EngagementData, eventId: string, emoji: string, mine: boolean): void {
  data.reactions.count++;

  if (mine) {
    data.reactions.userReacted = true;
    data.reactions.userReactions.add(emoji);
  }

  // Update or add to groups
  const existingGroup = data.reactions.groups.find(g => g.emoji === emoji);
  if (existingGroup) {
    existingGroup.count++;
    if (mine) existingGroup.userReacted = true;
  } else {
    data.reactions.groups.push({ emoji, count: 1, userReacted: mine, ...pictureOf(eventId, emoji) });
  }

  // Sort groups by count
  data.reactions.groups.sort((a, b) => b.count - a.count);
}

/** Only count one reaction per user per emoji. False if this one is already in. */
function isNewReaction(targetEventId: string, pubkey: string, emoji: string): boolean {
  const pairKey = `${pubkey}:${emoji}`;
  let pairs = processedReactionPairs.get(targetEventId);
  if (!pairs) processedReactionPairs.set(targetEventId, (pairs = new Set()));
  if (pairs.has(pairKey)) return false;
  pairs.add(pairKey);
  return true;
}

function processReaction(data: EngagementData, event: NDKEvent, targetEventId: string): void {
  // Normalize reaction content
  const emoji = reactionEmoji(event.content, event.tags);
  if (emoji === null) return; // a custom emoji without its picture
  rememberPicture(targetEventId, emoji, reactionUrl(event.content, event.tags));

  // One we published ourselves is already in (trackOptimisticReaction): this is its echo.
  optimisticReactions.delete(`${targetEventId}:${event.pubkey}:${emoji}`);
  if (!isNewReaction(targetEventId, event.pubkey, emoji)) return;

  const one = contributionOf(targetEventId, event.pubkey);
  one.emojis.push(emoji);
  if (!one.hidden) addReaction(data, targetEventId, emoji, event.pubkey === account);
}

function processRepost(data: EngagementData, event: NDKEvent, targetEventId: string): void {
  const one = contributionOf(targetEventId, event.pubkey);
  // Check if this matches an optimistic repost we already added. Prevents
  // double counting when the relay echoes our just-published kind-6 back
  // through the subscription. The subscription handler's processedEventIds
  // dedup is a second line of defense (markEventAsProcessed call in
  // NoteRepost.svelte), but that can race if the echo arrives before
  // publish() resolves, so this content-level check runs first. The entry
  // expires; the reader's own repost still counts once.
  if (optimisticReposts.delete(`${targetEventId}:${event.pubkey}`)) return;
  if (event.pubkey === account && one.reposts > 0) return;

  one.reposts++;
  if (one.hidden) return;
  data.reposts.count++;
  if (event.pubkey === account) data.reposts.userReposted = true;
}

function processZap(data: EngagementData, event: NDKEvent, eventId: string): void {
  const { sats: amountSats } = extractZapAmountSats(event);
  if (amountSats <= 0) return;
  // Keep data.zaps.totalAmount in millisats for backward compatibility with
  // callers that divide by 1000 at display time (NoteTotalZaps, ShareNoteImageCard,
  // ThreadCommentActions, shareNoteImage, FoodstrFeedOptimized glow tier).
  const amountMillisats = amountSats * 1000;

  // Extract zapper info from the zap request in the description tag.
  // The kind-9734 zap request lives JSON-encoded in the receipt's
  // `description` tag — its `pubkey` is the actual zapper and its
  // `content` is the user-typed zap message.
  let zapperPubkey = event.pubkey; // fallback to zapper service pubkey
  let zapComment: string | undefined;
  try {
    const descTag = event.tags.find(t => t[0] === 'description')?.[1];
    if (descTag) {
      const zapRequest = JSON.parse(descTag);
      if (zapRequest.pubkey) {
        zapperPubkey = zapRequest.pubkey;
      }
      if (typeof zapRequest.content === 'string' && zapRequest.content.length > 0) {
        zapComment = zapRequest.content;
      }
    }
  } catch {
    // Failed to parse description, use event pubkey and no comment
  }

  // Check if this matches an optimistic zap we already added
  let matchedOptimistic = false;
  let matchedOptimisticMillisats = 0;
  const now = Date.now();
  const fiveMinutesAgo = now - 5 * 60 * 1000;

  for (const [key, optimistic] of optimisticZaps.entries()) {
    const amountDiff = Math.abs(optimistic.amountMillisats - amountMillisats);
    // Within 10% or 1 sat (1000 msat) to account for rounding
    const amountMatch = amountDiff < optimistic.amountMillisats * 0.1 || amountDiff < 1000;
    const timeMatch = optimistic.timestamp > fiveMinutesAgo;

    if (key.startsWith(`${eventId}:${zapperPubkey}:`) && amountMatch && timeMatch) {
      matchedOptimistic = true;
      matchedOptimisticMillisats = optimistic.amountMillisats;
      optimisticZaps.delete(key);
      break;
    }
  }

  if (!matchedOptimistic) {
    data.zaps.totalAmount += amountMillisats;
    data.zaps.count++;
  } else {
    // Replace optimistic amount with real amount for accuracy
    data.zaps.totalAmount = data.zaps.totalAmount - matchedOptimisticMillisats + amountMillisats;
  }

  contributionOf(eventId, zapperPubkey).zapped = true;
  if (zapperPubkey === account) {
    data.zaps.userZapped = true;
  }

  const zapTimestamp = event.created_at && event.created_at > 1000000000
    ? event.created_at
    : Math.floor(Date.now() / 1000);

  const existingZapper = data.zaps.topZappers.find(z => z.pubkey === zapperPubkey);
  if (existingZapper) {
    if (!matchedOptimistic) {
      existingZapper.amount += amountSats;
    }
    existingZapper.timestamp = Math.max(existingZapper.timestamp, zapTimestamp);
    // Keep the most recent non-empty comment so the pill detail surfaces
    // the message the user just sent rather than an older blank zap.
    if (zapComment) {
      existingZapper.comment = zapComment;
    }
  } else {
    data.zaps.topZappers.push({
      pubkey: zapperPubkey,
      amount: amountSats,
      timestamp: zapTimestamp,
      comment: zapComment
    });
  }

  data.zaps.topZappers.sort((a, b) => b.amount - a.amount);
  if (data.zaps.topZappers.length > 10) {
    data.zaps.topZappers = data.zaps.topZappers.slice(0, 10);
  }
}

// Mark a reaction/engagement event as already processed to prevent double counting
// Call this after optimistic updates + successful publish. A note that shows a saved copy
// has no Set yet, and must not get one here: the next fetch would take the copy for a count
// and add every reaction to it again. That fetch starts from what trackOptimistic* put in.
export function markEventAsProcessed(targetEventId: string, processedEventId: string): void {
  processedEventIds.get(targetEventId)?.add(processedEventId);
}

// Track an optimistic reaction BEFORE publishing to prevent double counting
// Call this before publishReaction to mark that we're expecting this reaction
export function trackOptimisticReaction(
  targetEventId: string,
  emoji: string,
  userPubkey: string,
  url?: string
): void {
  rememberPicture(targetEventId, emoji, url);
  if (!isNewReaction(targetEventId, userPubkey, emoji)) return;
  contributionOf(targetEventId, userPubkey).emojis.push(emoji);
  const now = Date.now();
  const key = `${targetEventId}:${userPubkey}:${emoji}`;
  
  optimisticReactions.set(key, {
    emoji,
    timestamp: now,
    userPubkey
  });
  
  // Clean up old optimistic reactions (older than 2 minutes)
  const twoMinutesAgo = now - 2 * 60 * 1000;
  for (const [k, reaction] of optimisticReactions.entries()) {
    if (reaction.timestamp < twoMinutesAgo) {
      optimisticReactions.delete(k);
    }
  }
}

// Clear an optimistic reaction (call on publish failure to allow retry)
export function clearOptimisticReaction(targetEventId: string, emoji: string, userPubkey: string): void {
  const key = `${targetEventId}:${userPubkey}:${emoji}`;
  if (!optimisticReactions.delete(key)) return;
  processedReactionPairs.get(targetEventId)?.delete(`${userPubkey}:${emoji}`);
  const one = contributionOf(targetEventId, userPubkey);
  one.emojis = one.emojis.filter((e) => e !== emoji);
}

// Track an optimistic repost BEFORE publishing to prevent double counting when
// the relay echoes our kind-6 back through the subscription. NIP-18 is one
// repost per user per target, so the key is (targetEventId, userPubkey).
export function trackOptimisticRepost(targetEventId: string, userPubkey: string): void {
  const now = Date.now();
  const key = `${targetEventId}:${userPubkey}`;

  optimisticReposts.set(key, { timestamp: now });
  contributionOf(targetEventId, userPubkey).reposts++;

  // Clean up old optimistic reposts (older than 2 minutes) to bound growth
  // if a publish silently never echoed.
  const twoMinutesAgo = now - 2 * 60 * 1000;
  for (const [k, repost] of optimisticReposts.entries()) {
    if (repost.timestamp < twoMinutesAgo) {
      optimisticReposts.delete(k);
    }
  }
}

// Clear an optimistic repost (call on publish failure to allow retry)
export function clearOptimisticRepost(targetEventId: string, userPubkey: string): void {
  const key = `${targetEventId}:${userPubkey}`;
  if (optimisticReposts.delete(key)) contributionOf(targetEventId, userPubkey).reposts--;
}

// Cleanup function for when a note is removed from view
export function cleanupEngagement(eventId: string): void {
  // Drop any queued-but-unapplied events: the dedup Sets for this id are
  // wiped below, and flushing queued events against a fresh Set would
  // double-count them when a future subscription re-delivers them.
  pendingEngagementEvents.delete(eventId);
  // Invalidate any pending EOSE/timeout completion for this note so it
  // can't finalize a store or subscription created after this cleanup.
  fetchGenerations.delete(eventId);
  // And any fetch still awaiting relay lookups, so it neither resumes nor
  // gets handed out as the answer to a later fetch for the same note.
  fetchEpochs.set(eventId, (fetchEpochs.get(eventId) ?? 0) + 1);
  inFlightFetches.delete(eventId);

  // Clean up persistent subscription
  const persistent = persistentSubscriptions.get(eventId);
  if (persistent) {
    persistent.sub.stop();
    persistentSubscriptions.delete(eventId);
  }
  
  // Clean up legacy subscriptions
  const subs = activeSubscriptions.get(eventId);
  if (subs) {
    subs.forEach(sub => sub.stop());
    activeSubscriptions.delete(eventId);
  }
  
  // Clear processed events tracking
  processedEventIds.delete(eventId);
  processedReactionPairs.delete(eventId);
  contributions.delete(eventId);
  pictures.delete(eventId);
  
  // Clear counting in progress flag and any pending server count floor
  subscriptionCountingInProgress.delete(eventId);
  serverCountFloors.delete(eventId);
  
  // Clean up optimistic zaps for this event
  for (const [key] of optimisticZaps.entries()) {
    if (key.startsWith(`${eventId}:`)) {
      optimisticZaps.delete(key);
    }
  }
  
  // Clean up optimistic reactions for this event
  for (const [key] of optimisticReactions.entries()) {
    if (key.startsWith(`${eventId}:`)) {
      optimisticReactions.delete(key);
    }
  }

  // Clean up optimistic reposts for this event
  for (const [key] of optimisticReposts.entries()) {
    if (key.startsWith(`${eventId}:`)) {
      optimisticReposts.delete(key);
    }
  }
}

// Optimistically update zap count when zap is initiated
// This provides immediate feedback while the zap is processing
// The subscription will correct the count when the real zap receipt arrives
export function optimisticZapUpdate(
  eventId: string,
  amountMillisats: number,
  userPublickey: string,
  comment?: string
): void {
  const store = getEngagementStore(eventId);
  const amountSats = Math.floor(amountMillisats / 1000);
  const now = Date.now();

  // Track this optimistic zap (keyed by eventId + userPubkey + timestamp for uniqueness)
  const optimisticKey = `${eventId}:${userPublickey}:${now}`;
  optimisticZaps.set(optimisticKey, {
    amountMillisats,
    timestamp: now,
    userPubkey: userPublickey
  });

  // Clean up old optimistic zaps (older than 5 minutes)
  const fiveMinutesAgo = now - 5 * 60 * 1000;
  for (const [key, zap] of optimisticZaps.entries()) {
    if (zap.timestamp < fiveMinutesAgo) {
      optimisticZaps.delete(key);
    }
  }

  contributionOf(eventId, userPublickey).zapped = true;
  store.update(s => {
    const updated = { ...s };

    // Optimistically add the zap amount and count
    // totalAmount is stored in millisats (consumers divide by 1000 at display)
    updated.zaps.totalAmount += amountMillisats;
    updated.zaps.count += 1;
    updated.zaps.userZapped = true;
    // Intentionally NOT bumping lastSelfZapAt here. The optimistic update
    // runs after LNURL succeeds but before the actual payment confirms —
    // a celebration animation hooked to that moment would fire before
    // the payment is done, then again at completion. UI animations
    // (sparkle burst) watch lastSelfZapAt which is set by
    // markSelfZapCompleted() only after the payment is fully through.

    // Add or update zapper in the list optimistically
    const existingZapper = updated.zaps.topZappers.find(z => z.pubkey === userPublickey);
    if (existingZapper) {
      existingZapper.amount += amountSats;
      existingZapper.timestamp = Math.floor(Date.now() / 1000);
      if (comment) existingZapper.comment = comment;
    } else {
      updated.zaps.topZappers.push({
        pubkey: userPublickey,
        amount: amountSats,
        timestamp: Math.floor(Date.now() / 1000),
        comment: comment || undefined
      });
    }

    // Sort by amount descending, keep top 10
    updated.zaps.topZappers.sort((a, b) => b.amount - a.amount);
    if (updated.zaps.topZappers.length > 10) {
      updated.zaps.topZappers = updated.zaps.topZappers.slice(0, 10);
    }

    // Save to cache with optimistic update
    saveToCache(eventId, updated);

    return updated;
  });
}

/**
 * Mark a self-zap as fully completed (payment confirmed). Bumps
 * lastSelfZapAt so UI animations keyed off it (sparkle burst) fire
 * exactly once per zap — at completion, not during the in-flight
 * optimistic window. Call this from the zap path right after the
 * payment provider returns success.
 */
export function markSelfZapCompleted(eventId: string): void {
  const store = getEngagementStore(eventId);
  store.update(s => {
    const updated = { ...s };
    updated.zaps.lastSelfZapAt = Date.now();
    saveToCache(eventId, updated);
    return updated;
  });
}

/**
 * Roll back a previously-applied optimistic zap update. Call this when a
 * zap fails to complete (LNURL has no callback, payment errored, etc.) so
 * the phantom count doesn't linger on the note until a real receipt
 * arrives (which it won't, because no zap was made).
 *
 * Pass the EXACT amount you originally passed to optimisticZapUpdate so
 * we subtract the right value. If multiple optimistic entries exist for
 * the same user+event we revert the most recent one.
 */
export function revertOptimisticZap(
  eventId: string,
  amountMillisats: number,
  userPublickey: string
): void {
  const store = getEngagementStore(eventId);
  const amountSats = Math.floor(amountMillisats / 1000);

  // Remove the most recent matching tracking entry so a later real
  // receipt isn't accidentally matched to this reverted optimistic.
  let mostRecentKey: string | null = null;
  let mostRecentTs = 0;
  for (const [key, opt] of optimisticZaps.entries()) {
    if (
      key.startsWith(`${eventId}:${userPublickey}:`) &&
      opt.amountMillisats === amountMillisats &&
      opt.timestamp > mostRecentTs
    ) {
      mostRecentKey = key;
      mostRecentTs = opt.timestamp;
    }
  }
  if (mostRecentKey) {
    optimisticZaps.delete(mostRecentKey);
  }

  store.update(s => {
    const updated = { ...s };
    updated.zaps.totalAmount = Math.max(0, updated.zaps.totalAmount - amountMillisats);
    updated.zaps.count = Math.max(0, updated.zaps.count - 1);

    // Subtract from the user's entry; remove if it drops to 0.
    const idx = updated.zaps.topZappers.findIndex(z => z.pubkey === userPublickey);
    if (idx !== -1) {
      const zapper = updated.zaps.topZappers[idx];
      const newAmount = zapper.amount - amountSats;
      if (newAmount <= 0) {
        updated.zaps.topZappers.splice(idx, 1);
        // Only flip userZapped off if there are no other zaps from this user.
        const stillHasZap = updated.zaps.topZappers.some(z => z.pubkey === userPublickey);
        if (!stillHasZap) {
          updated.zaps.userZapped = false;
          contributionOf(eventId, userPublickey).zapped = false;
        }
      } else {
        zapper.amount = newAmount;
      }
      updated.zaps.topZappers.sort((a, b) => b.amount - a.amount);
    }

    saveToCache(eventId, updated);
    return updated;
  });
}

// Force refresh engagement data for an event (bypasses cache)
export async function refreshEngagement(
  ndk: NDK,
  eventId: string,
  userPublickey: string
): Promise<void> {
  // Clear processed events to allow re-processing
  processedEventIds.delete(eventId);
  processedReactionPairs.delete(eventId);
  contributions.delete(eventId);
  pictures.delete(eventId);
  
  // Reset store to loading state but keep existing data
  const store = getEngagementStore(eventId);
  store.update(s => ({ ...s, loading: true }));
  
  // Close existing subscription to force reconnect
  cleanupEngagement(eventId);
  
  // Fetch fresh data
  await fetchEngagement(ndk, eventId, userPublickey);
}

// Get engagement stats for monitoring
export function getEngagementStats(): {
  storeCount: number;
  subscriptionCount: number;
  persistentSubscriptionCount: number;
  processedEventsCount: number;
} {
  return {
    storeCount: engagementStores.size,
    subscriptionCount: activeSubscriptions.size,
    persistentSubscriptionCount: persistentSubscriptions.size,
    processedEventsCount: processedEventIds.size
  };
}

// Batch fetch for multiple events (more efficient)
// Uses server API batch endpoint first, then falls back to NDK subscriptions
export async function batchFetchEngagement(
  ndk: NDK,
  eventIds: string[],
  userPublickey: string
): Promise<void> {
  if (!eventIds.length || !ndk) return;
  
  // Filter to only fetch events we don't have fresh data for
  // Use shorter TTL (5 min) for batch refresh to ensure counts are current
  const REFRESH_TTL = 5 * 60 * 1000; // 5 minutes - refresh if older than this
  const toFetch = eventIds.filter(id => {
    const store = getEngagementStore(id);
    const data = get(store);
    // Refresh if no data, or if data is stale (> 5 min), or if loading failed
    return !data.lastFetched || 
           Date.now() - data.lastFetched > REFRESH_TTL || 
           (data.loading && Date.now() - data.lastFetched > 60000); // Stuck loading > 1 min
  });
  
  if (!toFetch.length) return;

  // FAST PATH: Try server batch API first
  try {
    const apiCounts = await batchFetchFromServerAPI(toFetch);
    
    if (apiCounts.size > 0) {
      for (const [eventId, counts] of apiCounts) {
        // Record server counts as a monotonic floor so that if the batch
        // subscription resets counts for first-time counting and later times
        // out or gets partial relay delivery, confirmed server counts are never lost.
        serverCountFloors.set(eventId, counts);
        if (processedEventIds.has(eventId)) {
          const store = getEngagementStore(eventId);
          store.update(s => {
            // Same rule as the single-note path: a partial answer may raise
            // a count, never lower one the live subscription already found.
            const updated = { ...s };
            updated.reactions.count = raiseCount(
              updated.reactions.count,
              withoutMutedPeople(eventId, 'reactions', counts.reactions)
            );
            updated.comments.count = raiseCount(updated.comments.count, counts.comments);
            updated.reposts.count = raiseCount(
              updated.reposts.count,
              withoutMutedPeople(eventId, 'reposts', counts.reposts)
            );
            updated.zaps.count = raiseCount(updated.zaps.count, counts.zaps);
            updated.loading = false;
            updated.lastFetched = Date.now();
            saveToCache(eventId, updated);
            return updated;
          });
        }
      }
      
      // Still run NDK subscription for user-specific data (userReacted, topZappers, etc.)
    }
  } catch {
    // API failed, continue with NDK subscription
  }
  
  // FULL PATH: NDK subscription for accurate counts + user state
  // Completion tokens for this batch, one per note (see fetchGenerations).
  const generations = new Map<string, number>();
  // Init-if-absent on the dedup Sets — never wipe them here. The batch
  // subscription shares `processedEventIds` with any per-event subscription
  // that fetchEngagement may have already opened for the same eventId.
  // Wiping the Set at batch-entry caused the in-flight single subs and
  // the new batch sub to each count the same event against a fresh Set
  // (F5-B fingerprint). Eviction happens only in cleanupEngagement when
  // the event leaves the viewport.
  toFetch.forEach(id => {
    // Only reset counts to 0 when we're creating the dedup Set for the
    // first time for this id. If the Set is already populated (e.g. a
    // per-event `fetchEngagement` ran for this id moments ago), the
    // accumulated counts in `store` were produced against that Set —
    // wiping counts while preserving the Set would cause this batch sub
    // to dedup every historical event without ever re-counting them,
    // leaving counts stuck at 0.
    const isFirstInit = !processedEventIds.has(id);
    if (isFirstInit) {
      processedEventIds.set(id, new Set());
    }
    if (!processedReactionPairs.has(id)) {
      processedReactionPairs.set(id, new Set());
    }

    // Mark that subscription counting is in progress
    subscriptionCountingInProgress.add(id);
    generations.set(id, beginFetchGeneration(id));

    if (isFirstInit) {
      const store = getEngagementStore(id);
      store.update(s => ({
        ...s,
        ...knownSoFar(id),
        comments: { count: 0 },
        zaps: { ...s.zaps, count: 0, totalAmount: 0, topZappers: [] },
        loading: true
      }));
    } else {
      // Re-entry: preserve counts; just flag loading so UI reflects
      // the refresh.
      const store = getEngagementStore(id);
      store.update(s => ({ ...s, loading: true }));
    }
  });
  
  const filter = {
    kinds: [7, 6, 9735, 1],
    '#e': toFetch
  };
  
  let eoseReceived = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  
  try {
    const sub = ndk.subscribe(filter, { closeOnEose: true });
    
    sub.on('event', (event: NDKEvent) => {
      // Route by the event's effective NIP-10 target. Matching on the
      // first e-tag in `toFetch` mis-routes context-tagged events
      // ([root, intermediary, target]) to their root, and matching any
      // position counts them against every note they mention. Zap
      // receipts keep any-position matching (see engagementTargetsNote).
      const routedId =
        event.kind === 9735
          ? event.tags.find((t) => t[0] === 'e' && toFetch.includes(t[1]))?.[1]
          : getEngagementTargetId(event.tags);
      if (!routedId || !toFetch.includes(routedId)) return;
      const targetEventId = routedId;

      const processed = processedEventIds.get(targetEventId);
      if (!processed || !event.id || processed.has(event.id)) return;
      processed.add(event.id);

      queueEngagementEvent(targetEventId, event);
    });

    // EOSE and the timeout fallback finalize every note in the batch
    // through the same path exactly once: queued events applied, counts
    // reconciled, loading cleared and the result persisted in a single
    // store update + cache write per note (see flushEngagementEvents).
    sub.on('eose', () => {
      if (eoseReceived) return;
      eoseReceived = true;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      toFetch.forEach(id => completeEngagementFetch(id, generations.get(id)!));
    });
    
    // Timeout fallback — also stop the subscription so timed-out batch subs don't leak
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      if (eoseReceived) return;
      eoseReceived = true;
      sub.stop();
      toFetch.forEach(id => completeEngagementFetch(id, generations.get(id)!));
    }, 10000);
    
  } catch (error) {
    console.error('Error batch fetching engagement:', error);
    toFetch.forEach(id => completeEngagementFetch(id, generations.get(id)!));
  }
}

// Refresh engagement data for the N most-recently-touched active events.
// Intended for tab-return: the user is looking at what they were last looking
// at, so those are the counts most likely to surprise them by being stale.
// batchFetchEngagement applies its own 5-minute TTL, so calling this on every
// tab-return is cheap when nothing has actually gone stale.
export async function refreshActiveEngagement(
  ndk: NDK,
  userPublickey: string,
  maxEvents = 20
): Promise<void> {
  if (!ndk) return;
  const mostRecent = Array.from(persistentSubscriptions.entries())
    .sort((a, b) => b[1].lastActivity - a[1].lastActivity)
    .slice(0, maxEvents)
    .map(([eventId]) => eventId);

  if (mostRecent.length === 0) return;

  console.debug('[Engagement] refreshing', mostRecent.length, 'events on tab visible');
  await batchFetchEngagement(ndk, mostRecent, userPublickey);
}

// Clear all caches (for logout, etc)
export function clearAllEngagementCaches(): void {
  // Stop persistent subscriptions
  persistentSubscriptions.forEach(({ sub }) => sub.stop());
  persistentSubscriptions.clear();
  
  // Stop cleanup interval
  if (subscriptionCleanupInterval) {
    clearInterval(subscriptionCleanupInterval);
    subscriptionCleanupInterval = null;
  }
  
  // Stop legacy subscriptions
  activeSubscriptions.forEach(subs => subs.forEach(sub => sub.stop()));
  activeSubscriptions.clear();

  // Drop queued events and stop the flush timer
  pendingEngagementEvents.clear();
  if (engagementFlushTimer !== null) {
    clearTimeout(engagementFlushTimer);
    engagementFlushTimer = null;
  }
  // Pending EOSE/timeout completions must not recreate cleared stores
  fetchGenerations.clear();
  // Nor may a fetch that was mid-await resume, or be reused, after this.
  globalFetchEpoch += 1;
  inFlightFetches.clear();

  // Clear stores
  engagementStores.clear();
  processedEventIds.clear();
  processedReactionPairs.clear();
  contributions.clear();
  pictures.clear();
  subscriptionCountingInProgress.clear();
  serverCountFloors.clear();
  optimisticZaps.clear();
  optimisticReactions.clear();
  optimisticReposts.clear();
  cacheWritesSincePrune = 0;
  
  // Clear localStorage cache
  if (browser) {
    const keys = Object.keys(localStorage).filter(k => k.startsWith(CACHE_KEY_PREFIX));
    keys.forEach(k => localStorage.removeItem(k));
  }
  
  console.log('[Engagement] All caches cleared');
}

