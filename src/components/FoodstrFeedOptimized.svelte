<script context="module" lang="ts">
  export function portal(node: HTMLElement, target: HTMLElement) {
    target.appendChild(node);

    return {
      destroy() {
        if (node.parentNode === target) {
          target.removeChild(node);
        }
      }
    };
  }
</script>

<script lang="ts">
  import { feedScrollTarget, feedScrollTop, isAtTop } from '$lib/feed/scrollTop';
  import { onMount, onDestroy, createEventDispatcher } from 'svelte';
  import { get } from 'svelte/store';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { validateMarkdownTemplate } from '$lib/recipeValidator';
  import { RECIPE_TAGS } from '$lib/consts';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { buildPoolRelaySet } from '$lib/eventFetch';
  import {
    ndk,
    userPublickey,
    ensureNdkConnected,
    normalizeRelayUrl,
    getConnectedRelays,
    getCurrentRelayGeneration,
    onRelaySwitchStopSubscriptions
  } from '$lib/nostr';
  // The one implementation of the hellthread rule — the notification path uses
  // the same export, so the two surfaces cannot drift.
  import { isHellthread as isHellthreadNote } from '$lib/notificationUtils';
  import { buildNotePreview } from '$lib/notePreview';
  import { scanNostrRefs } from '$lib/nostrRefScan';
  import { foodFilterSetting } from '$lib/foodFilterSettings';
  import MediaLightbox from './MediaLightbox.svelte';
  import { muteListStore, mutedPubkeys } from '$lib/muteListStore';
  import { NoteCopies } from '$lib/feed/noteCopies';
  import { RepostOriginals, signedCopy } from '$lib/feed/repostedNote';
  import { readDeviceMutes, setDeviceMute } from '$lib/deviceMutes';
  import { isEventMutedBy, isPubkeyMuted } from '$lib/muteFilter';
  import { hiddenPosts } from '$lib/deletedPosts';
  import Avatar from './Avatar.svelte';
  import type { NDKSubscription } from '@nostr-dev-kit/ndk';
  import { NDKEvent, NDKSubscriptionCacheUsage } from '@nostr-dev-kit/ndk';
  import { MAX_HASHTAGS, hashtagCount as countHashtags } from '$lib/hashtags';
  import { passesOnlyFoodStopgap } from '$lib/onlyFoodStopgap';
  import { isBlockedEvent } from '$lib/blockedAccounts';
  import { hiddenListReady } from '$lib/hiddenListClient';
  import { isPantryOnly } from '$lib/pantryPosts';
  import { keepPantrySource } from '$lib/relayHints';
  import NoteTotalLikes from './NoteTotalLikes.svelte';
  import NoteReactionPills from './NoteReactionPills.svelte';
  import NoteTotalComments from './NoteTotalComments.svelte';
  import NoteTotalZaps from './NoteTotalZaps.svelte';
  import NoteRepost from './NoteRepost.svelte';
  import NoteBookmark from './NoteBookmark.svelte';
  import { openMonoReply } from '$lib/monoComposerStore';
  import CheffyMediaReview from './CheffyMediaReview.svelte';
  import PostEngagementDrawer from './PostEngagementDrawer.svelte';
  import PostEngagementToggle from './PostEngagementToggle.svelte';
  import CommentThread from './comments/CommentThread.svelte';
  import ZapModal from './ZapModal.svelte';
  import ShareModal from './ShareModal.svelte';
  import PostActionsMenu from './PostActionsMenu.svelte';
  import NoteContent from './NoteContent.svelte';
  import SendingPosts from './SendingPosts.svelte';
  import PollDisplay from './PollDisplay.svelte';
  import MediaCarousel from './MediaCarousel.svelte';
  import SensitiveCover from './SensitiveCover.svelte';
  import { isSensitive, previewContent } from '$lib/contentWarning';
  import AuthorName from './AuthorName.svelte';
  import CustomName from './CustomName.svelte';
  import PowBadge from './PowBadge.svelte';
  import {
    generateNoteImage,
    generateImageFilename,
    extractNostrReferences,
    decodeNostrReference,
    type EngagementData as ShareEngagementData,
    type ReferencedNote
  } from '$lib/shareNoteImage';
  import { optimizeImageUrl, getOptimalFormat } from '$lib/imageOptimizer';
  import { stripQuotedNoteReferences } from '$lib/feed/noteContent';
  import { imetaAltByUrl, parseImeta } from '$lib/feed/imeta';
  import { parseCoordinate } from '$lib/coordinate';
  import { isAddressableVideoKind } from '$lib/nip71';
  import VideoEmbedCard from './VideoEmbedCard.svelte';
  import { compressedCacheManager } from '$lib/compressedCache';
  import FeedErrorBoundary from './FeedErrorBoundary.svelte';
  import FeedPostSkeleton from './FeedPostSkeleton.svelte';
  import LoadingState from './LoadingState.svelte';
  import { nip19, type Event as SignedEvent } from 'nostr-tools';
  import { eventIdPath, parseEventRef } from '$lib/utils/eventUrl';
  import { openNote } from '$lib/shownNotes';
  import ClientAttribution from './ClientAttribution.svelte';

  let portalTarget: HTMLElement | null = null;

  // Outbox model for efficient following feed
  import {
    fetchFollowingEvents,
    getFollowedPubkeys,
    prewarmOutboxCache,
    prefetchRelayLists,
    type OutboxFetchResult
  } from '$lib/followOutbox';

  // Startup coordination - signal when feed's initial load is done
  import { feedInitialLoadDone } from '$lib/startupState';

  // Reply context prefetching for better UX
  import {
    prefetchReplyContexts,
    isReplyForScope,
    isTopLevelForScope,
    isThreadReply
  } from '$lib/replyContext';
  import { getReplyParentId, isEventRootedComment } from '$lib/thread/replyParent';

  // IndexedDB event store for cache rehydration (instant paint)
  import { getEventStore, cacheFeedEvents } from '$lib/eventStore';
  import { requireAuth } from '$lib/auth/requireAuth';

  // Batched engagement fetching for reactions/subscriptions
  import {
    batchFetchEngagement,
    getEngagementStore,
    fetchEngagement,
    cleanupEngagement,
    optimisticZapUpdate,
    markSelfZapCompleted,
    type EngagementData
  } from '$lib/engagementCache';

  // Primal cache for fast feed fetching (aggregates from 100+ relays)
  import {
    fetchFeedFromPrimal,
    fetchGlobalFromPrimal,
    fetchContactListFromPrimal
  } from '$lib/primalCache';

  // Membership checking for member feed
  async function checkMembershipStatus(
    pubkey: string
  ): Promise<{ hasActiveMembership: boolean; tier?: string }> {
    try {
      const res = await fetch('/api/membership/check-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey })
      });

      if (!res.ok) {
        return { hasActiveMembership: false };
      }

      const data = await res.json();
      return {
        hasActiveMembership: data.isActive === true,
        tier: data.member?.tier
      };
    } catch {
      return { hasActiveMembership: false };
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // PROPS
  // ═══════════════════════════════════════════════════════════════

  export let authorPubkey: string | undefined = undefined;
  export let hideAvatar: boolean = false;
  export let hideAuthorName: boolean = false;
  // 'global' is what a profile runs in, together with `authorPubkey`. Without an
  // author it would be posts from anyone: see isAnyoneFeed.
  export let filterMode: 'global' | 'following' | 'replies' | 'members' = 'global';
  // When `authorPubkey` is set, restrict to top-level notes or replies only.
  // 'all' (default) preserves the prior behavior for any other call sites.
  export let authorScope: 'all' | 'top-level' | 'replies' = 'all';

  // Empty feeds greet with a random food emoji instead of a warning icon.
  // Picked once per component instance.
  const EMPTY_FEED_FOOD_EMOJIS = [
    '🍳',
    '🥕',
    '🍅',
    '🥑',
    '🫑',
    '🥬',
    '🧄',
    '🧅',
    '🌽',
    '🍆',
    '🥔',
    '🍋',
    '🍞',
    '🧀',
    '🍝',
    '🍜',
    '🥘',
    '🍚',
    '🥗',
    '🍯'
  ];
  const emptyFoodEmoji =
    EMPTY_FEED_FOOD_EMOJIS[Math.floor(Math.random() * EMPTY_FEED_FOOD_EMOJIS.length)];

  // Exposed refresh function for pull-to-refresh
  export async function refresh(): Promise<void> {
    // If already refreshing, wait for it to complete
    if (isRefreshing) return;

    // If still loading, just wait for the load to complete
    // (don't show double refresh indicators)
    if (loading) {
      return;
    }

    isRefreshing = true;
    try {
      // Clear existing data for fresh load
      forgetSeen();
      paginationFloorTs = null;
      events = [];
      hasMore = true;
      loadingMore = false;
      visibleNotes = new Set();
      renderedNotes = new Set();
      clearRenderZoneState();
      followedPubkeysForRealtime = [];

      // Reload without cache
      await loadFoodstrFeed(false);
    } catch (err) {
      console.error('[Feed] Refresh error:', err);
      error = true;
    } finally {
      isRefreshing = false;
      // Ensure loading is also false after refresh completes
      loading = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // CONSTANTS - Compiled once at module level
  // ═══════════════════════════════════════════════════════════════

  // Food-related hashtags for filtering - expanded for better discovery
  const FOOD_HASHTAGS = [
    'foodstr',
    'cook',
    'cookstr',
    'zapcooking',
    'cooking',
    'drinkstr',
    'foodies',
    'carnivor',
    'carnivorediet',
    'soup',
    'soupstr',
    'drink',
    'eat',
    'burger',
    'steak',
    'steakstr',
    'dine',
    'dinner',
    'lunch',
    'breakfast',
    'supper',
    'yum',
    'snack',
    'snackstr',
    'dessert',
    'beef',
    'chicken',
    'bbq',
    'coffee',
    'mealprep',
    'meal',
    'recipe',
    'recipestr',
    'recipes',
    'food',
    'foodie',
    'foodporn',
    'instafood',
    'foodstagram',
    'foodblogger',
    'homecooking',
    'fromscratch',
    'baking',
    'baker',
    'pastry',
    'chef',
    'chefs',
    'cuisine',
    'gourmet',
    'restaurant',
    'restaurants',
    'pasta',
    'pizza',
    'sushi',
    'tacos',
    'taco',
    'burrito',
    'sandwich',
    'salad',
    'soup',
    'stew',
    'curry',
    'stirfry',
    'grill',
    'grilled',
    'roast',
    'roasted',
    'fried',
    'baked',
    'smoked',
    'fermented',
    'pickled',
    'preserved',
    'homemade',
    'vegan',
    'vegetarian',
    'keto',
    'paleo',
    'glutenfree',
    'dairyfree',
    'healthy',
    'nutrition',
    'nutritionist',
    'dietitian',
    'mealplan',
    'mealprep',
    'batchcooking'
  ];

  // Pre-compiled regexes for performance (compiled once at module level)
  // ═══════════════════════════════════════════════════════════════
  // FOOD FILTERING - HARD/SOFT KEYWORD SCORING SYSTEM
  // ═══════════════════════════════════════════════════════════════
  //
  // Include logic:
  // - Has food hashtag => include
  // - Has >= 1 HARD food word => include
  // - Has >= 2 SOFT food words => include
  //
  // HARD words = very low false-positive risk (1 hit is enough)
  // SOFT words = common in metaphor/news/etc (require 2 hits)
  //
  // Removals: "dish" (Dish Network), "ate" (too many non-food uses), "cook" (Cook Islands, etc.)

  // Hashtag terms (strong signal)
  const FOOD_HASHTAG_TERMS = [
    'foodstr',
    'cookstr',
    'zapcooking',
    'recipestr',
    'soupstr',
    'drinkstr',
    'snackstr',
    'steakstr',
    'mealprep',
    'foodies',
    'carnivor',
    'carnivorediet'
  ];

  // Hard words (very low false positive risk; 1 hit is enough)
  const HARD_FOOD_WORDS = [
    // Recipes & cooking intent
    'recipe',
    'recipes',
    'recipestr',
    'cooking',
    'baking',
    'bake',
    'chef',
    'chefs',
    'kitchen',
    'ingredient',
    'ingredients',
    'seasoned',
    'seasoning',
    'marinated',
    'saute',
    'sauteed',
    'simmer',
    'braised',
    'fermented',
    'pickled',
    'smoked',
    'slow cooked',
    'air fried',

    // Meals (strong real-world food signal)
    'breakfast',
    'lunch',
    'dinner',
    'dessert',
    'mealprep',
    'meal prep',
    'homecooking',
    'home cooked',
    'fromscratch',
    'homemade',

    // Food items & dishes
    'pasta',
    'pizza',
    'sushi',
    'taco',
    'tacos',
    'burrito',
    'sandwich',
    'salad',
    'soup',
    'stew',
    'curry',
    'burger',
    'steak',
    'bbq',
    'coffee',

    // Ingredients & staples
    'garlic',
    'onion',
    'tomato',
    'cheese',
    'butter',
    'olive oil',
    'rice',
    'beans',
    'eggs',
    'flour',

    // Diets & preferences (safe as hard)
    'vegan',
    'vegetarian',
    'keto',
    'paleo',
    'glutenfree',
    'gluten free',
    'dairyfree',
    'dairy free',

    // Restaurants (strong enough on Nostr)
    'restaurant',
    'restaurants'
  ];

  // Soft words (common metaphor / news words; require 2 hits)
  const SOFT_FOOD_WORDS = [
    // ambiguous/general
    'food',
    'meal',
    'supper',
    // slang/metaphor prone
    'spicy',
    'sweet',
    'flavor',
    'healthy',
    'organic',
    // journalism-metaphor prone
    'grill',
    'grilled',
    'roast',
    'roasted',
    // cuisines (can be ambiguous - e.g., "Italian politics")
    'italian',
    'mexican',
    'thai',
    'indian',
    'mediterranean',
    'japanese',
    'korean'
  ];

  // Helper to escape special regex characters
  function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Convert term to regex pattern (supports multi-word phrases)
  function termToPattern(term: string): string {
    const parts = term.trim().split(/\s+/).map(escapeRegex);
    if (parts.length === 1) return `\\b${parts[0]}\\b`;
    return `\\b${parts.join('\\s+')}\\b`;
  }

  // Build precompiled regexes
  const FOOD_HASHTAG_REGEX = new RegExp(
    `(?:^|\\s)#(${FOOD_HASHTAG_TERMS.map(escapeRegex).join('|')})\\b`,
    'i'
  );
  const HARD_FOOD_REGEX = new RegExp(HARD_FOOD_WORDS.map(termToPattern).join('|'), 'ig');
  const SOFT_FOOD_REGEX = new RegExp(SOFT_FOOD_WORDS.map(termToPattern).join('|'), 'ig');

  // Macro exclusion for economics phrases
  const MACRO_EXCLUDING_FOOD_ENERGY_REGEX = /\b(excluding|exclude)\s+food\s+and\s+energy\b/i;

  const URL_REGEX = /(https?:\/\/[^\s]+)/g;
  const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.svg'];
  const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v'];

  // MAX_HASHTAGS and the hashtag pattern live in $lib/hashtags, shared with
  // the composer so its counter and this filter cannot disagree.
  const BATCH_DEBOUNCE_MS = 300;
  const SUBSCRIPTION_TIMEOUT_MS = 4000;
  const PRIVATE_RELAY_TIMEOUT_MS = 15000; // Longer timeout for members relays (15 seconds)
  const ONE_DAY_SECONDS = 24 * 60 * 60;
  const THREE_DAYS_SECONDS = 3 * 24 * 60 * 60;
  const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;

  // Relay pools by purpose - optimized based on speed test results
  // Speed test: nostr.wine (305ms) > nos.lol (342ms) > purplepag.es (356ms)
  // NOTE: All URLs are normalized (no trailing slashes) to prevent duplicate connections
  const RELAY_POOLS = {
    recipes: ['wss://nos.lol', 'wss://relay.nostr.net'], // General relays with recipe content
    fallback: ['wss://relay.primal.net', 'wss://nostr.wine'], // Fast general relays for broader discovery
    discovery: ['wss://nostr.wine', 'wss://relay.primal.net', 'wss://purplepag.es'], // Additional relays for discovery
    profiles: ['wss://purplepag.es'], // Profile metadata (356ms, specialized for kind:0)
    members: ['wss://pantry.zap.cooking'] // Private member relay (The Pantry)
  };

  // ═══════════════════════════════════════════════════════════════
  // STATE
  // ═══════════════════════════════════════════════════════════════

  let events: NDKEvent[] = [];
  let loading = true;
  let error = false;
  let hasMore = true;
  let loadingMore = false;
  let isRefreshing = false;

  // Subscription management - store actual subscription references for proper cleanup
  let activeSubscriptions: NDKSubscription[] = [];
  let batchTimeout: ReturnType<typeof setTimeout> | null = null;
  let pendingEvents: NDKEvent[] = [];
  let lastEventTime: number = 0;

  // Track filter mode for reactive updates
  let lastFilterMode: 'global' | 'following' | 'replies' | 'members' = 'global';

  // Followed pubkeys for real-time subscriptions (populated by outbox module)
  let followedPubkeysForRealtime: string[] = [];

  // Reply context cache (parent note info)
  const replyContextCache = new Map<
    string,
    {
      authorName: string;
      authorPubkey: string;
      notePreview: string;
      previewImage?: string;
      noteId: string;
      loading: boolean;
      error?: string;
    }
  >();

  // Deduplication
  const seenEventIds = new Set<string>();
  // The other copies of those notes, for when the one on screen has to go.
  const noteCopies = new NoteCopies<NDKEvent>();

  // Reposts without a usable copy of their note wait here for the original.
  const repostOriginals = new RepostOriginals<NDKEvent>(
    async (ids) => {
      const members = filterMode === 'members';
      const notes = await fetchFromRelays(
        { ids, kinds: [1, 1068] },
        members ? RELAY_POOLS.members : [...RELAY_POOLS.recipes, ...RELAY_POOLS.fallback],
        members ? PRIVATE_RELAY_TIMEOUT_MS : SUBSCRIPTION_TIMEOUT_MS,
        true,
        members
      );
      return notes.filter((n) => !isBlockedEvent(n)).map((n) => n.rawEvent() as SignedEvent);
    },
    () => [filterMode, authorPubkey, authorScope].join(' '),
    showFoundRepost
  );

  // When this list was opened, and the reposts from before that whose note came
  // later: old posts, so they never count as new ones.
  let listOpenedAt = Math.floor(Date.now() / 1000);
  const olderReposts = new Set<string>();

  function forgetSeen() {
    seenEventIds.clear();
    noteCopies.clear();
    repostOriginals.clear();
    listOpenedAt = Math.floor(Date.now() / 1000);
    olderReposts.clear();
  }

  /** A copy of a note already here. Only after the view's own filters. */
  function keepCopy(event: NDKEvent) {
    noteCopies.keep(event, getRepostedBy(event));
  }

  // UI state
  // Share modal state
  let shareModalOpen = false;
  let shareUrl = '';
  let shareTitle = '';
  let shareImageUrl = '';
  let shareImageBlob: Blob | null = null;
  let shareImageName = 'zap-cooking-note.png';
  let shareModalEvent: NDKEvent | null = null;
  let isGeneratingShareImage = false;

  // Share as image state (direct share)
  let isGeneratingImage = false;
  let imageGenerationError: string | null = null;
  let expandedParentNotes: { [eventId: string]: boolean } = {}; // Track expanded parent notes
  let parentNoteCache: { [eventId: string]: NDKEvent | null } = {}; // Cache full parent notes
  // "Only Food" toggle — the member's own choice, persisted across reloads
  // (see $lib/foodFilterSettings). Defaults OFF for Following, Replies and
  // profile views: those are a promise about *who*, not about *what*. The
  // Global Food tab renders no toggle and food-filters regardless — see
  // foodFilterActive.
  let foodFilterEnabled = get(foodFilterSetting);

  // Modals
  let zapModal = false;
  let selectedEvent: NDKEvent | null = null;
  let imageModalOpen = false;
  let selectedEventImages: (string | { url: string; alt?: string })[] = [];

  // Blurhash placeholder map for the lightbox, parsed from the selected
  // event's NIP-92 imeta tags (Svelte 4 templates can't hold TS casts,
  // so the map is built here in the script).
  function blurhashMapFor(ev: NDKEvent | null): Map<string, string> {
    if (!ev) return new Map();
    return new Map(
      parseImeta(ev)
        .filter((m) => m.blurhash)
        .map((m) => [m.url, m.blurhash as string])
    );
  }
  let selectedImageIndex = 0;
  // The event whose images the modal shows — drives the blurhash map, so
  // it must be set by openImageModal, not borrowed from zap/share state.
  let imageModalEvent: NDKEvent | null = null;

  // Lazy loading for engagement components
  let visibleNotes = new Set<string>();
  let expandedEngagements = new Set<string>();

  function toggleEngagementDrawer(eventId: string) {
    const next = new Set(expandedEngagements);
    if (next.has(eventId)) {
      next.delete(eventId);
    } else {
      next.add(eventId);
    }
    expandedEngagements = next;
  }

  // Lazy DOM rendering — only mount full component tree for items near the viewport
  let renderedNotes = new Set<string>();

  // Fix A: Height-stable skeleton swaps — remember last measured height per post
  let measuredHeights = new Map<string, number>();

  // Fix B: Hysteresis debounce — last state change timestamp per event
  let renderZoneLastChange = new Map<string, number>();

  // Fix C: loadMore cooldown
  let loadMoreCooldownUntil = 0;
  let sentinelFiredThisFrame = false;

  // Pagination floor: the oldest event timestamp any pagination page has
  // actually FETCHED (duplicates included). When a page yields no new
  // unique events, `events` doesn't grow, so anchoring the next window on
  // the feed's oldest event would re-request the identical window forever
  // (relays happily re-serve the same popular events; food filtering is
  // client-side). Reset alongside seenEventIds wherever the feed reloads.
  let paginationFloorTs: number | null = null;

  // Fix D: Batch visibility updates per frame
  let pendingRenderUpdates = new Map<string, boolean>();
  let renderUpdateRafId: number | null = null;

  // Guard against rAF callbacks firing after component destroy
  let isDestroyed = false;

  /** Clear all render-zone auxiliary state (call wherever renderedNotes is reset) */
  function clearRenderZoneState() {
    measuredHeights.clear();
    renderZoneLastChange.clear();
    pendingRenderUpdates.clear();
    loadMoreCooldownUntil = 0;
  }

  // ═══════════════════════════════════════════════════════════════
  // STALE-WHILE-REVALIDATE STATE
  // ═══════════════════════════════════════════════════════════════
  // Show cached content instantly, then fetch fresh in background
  let backgroundLoading = false;
  let pendingNewEvents: NDKEvent[] = [];
  let showNewPostsButton = false;
  let isScrolledToTop = true;
  // Older reposts can wait in there too, until the reader is back at the top.
  $: newPostCount = pendingNewEvents.filter((e) => !isOlderRepost(e)).length;

  // ═══════════════════════════════════════════════════════════════
  // SHARED FEED OBSERVERS
  // ═══════════════════════════════════════════════════════════════
  // One IntersectionObserver instance per margin per feed, shared by
  // every note, instead of three instances per note. A long feed
  // session used to accumulate hundreds of live observers (one preload
  // + one enter + one leave per note); the browser handles many targets
  // on a single observer far more cheaply. Targets unregister in each
  // action's destroy(), and everything tears down in onDestroy.

  const preloadTargets = new Map<Element, string>();
  let preloadObserver: IntersectionObserver | null = null;

  const renderEnterTargets = new Map<Element, { eventId: string; node: HTMLElement }>();
  const renderLeaveTargets = new Map<Element, { eventId: string; node: HTMLElement }>();
  let renderEnterObserver: IntersectionObserver | null = null;
  let renderLeaveObserver: IntersectionObserver | null = null;

  const RENDER_HYSTERESIS_MS = 150;

  function teardownSharedObservers() {
    preloadObserver?.disconnect();
    preloadObserver = null;
    renderEnterObserver?.disconnect();
    renderEnterObserver = null;
    renderLeaveObserver?.disconnect();
    renderLeaveObserver = null;
    preloadTargets.clear();
    renderEnterTargets.clear();
    renderLeaveTargets.clear();
  }

  function lazyLoadAction(node: HTMLElement, eventId: string) {
    preloadObserver ??= new IntersectionObserver(
      (entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = preloadTargets.get(entry.target);
          if (id === undefined) continue;
          preloadTargets.delete(entry.target);
          observer.unobserve(entry.target);
          visibleNotes = visibleNotes.add(id);
        }
        visibleNotes = visibleNotes; // trigger reactivity
      },
      { rootMargin: '800px' } // Load engagement 800px before visible - much earlier preloading
    );

    preloadTargets.set(node, eventId);
    preloadObserver.observe(node);

    return {
      destroy() {
        preloadTargets.delete(node);
        // Keep the shared observer alive for other notes.
      }
    };
  }

  /**
   * Render-zone registration with hysteresis (Fix B) and batched updates
   * (Fix D). Two shared observers with different margins create a dead
   * zone that prevents oscillation when posts are near the boundary.
   * Measures height before swapping to skeleton (Fix A).
   */
  function renderZoneAction(node: HTMLElement, eventId: string) {
    const scrollRoot = document.getElementById('app-scroll') || null;

    // ENTER: 2000px margin — triggers full component render
    renderEnterObserver ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = renderEnterTargets.get(entry.target);
          if (!target || renderedNotes.has(target.eventId)) continue;
          const lastChange = renderZoneLastChange.get(target.eventId) || 0;
          if (Date.now() - lastChange < RENDER_HYSTERESIS_MS) continue;
          pendingRenderUpdates.set(target.eventId, true);
          scheduleRenderFlush();
        }
      },
      { rootMargin: '2000px', root: scrollRoot }
    );

    // LEAVE: 3000px margin — triggers skeleton swap (wider = dead zone gap)
    renderLeaveObserver ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) continue;
          const target = renderLeaveTargets.get(entry.target);
          if (!target || !renderedNotes.has(target.eventId)) continue;
          const lastChange = renderZoneLastChange.get(target.eventId) || 0;
          if (Date.now() - lastChange < RENDER_HYSTERESIS_MS) continue;
          // Fix A: measure height before swapping to skeleton
          measuredHeights.set(target.eventId, target.node.offsetHeight);
          pendingRenderUpdates.set(target.eventId, false);
          scheduleRenderFlush();
        }
      },
      { rootMargin: '3000px', root: scrollRoot }
    );

    renderEnterTargets.set(node, { eventId, node });
    renderLeaveTargets.set(node, { eventId, node });
    renderEnterObserver.observe(node);
    renderLeaveObserver.observe(node);

    return {
      destroy() {
        renderEnterTargets.delete(node);
        renderLeaveTargets.delete(node);
        renderEnterObserver?.unobserve(node);
        renderLeaveObserver?.unobserve(node);
      }
    };
  }

  /**
   * Fix D: Batch all render-zone state changes into a single rAF callback
   * to prevent multiple Svelte re-renders during IntersectionObserver bursts.
   */
  function scheduleRenderFlush() {
    if (renderUpdateRafId !== null || isDestroyed) return;
    renderUpdateRafId = requestAnimationFrame(() => {
      if (isDestroyed) return;
      renderUpdateRafId = null;
      let changed = false;
      for (const [id, shouldRender] of pendingRenderUpdates) {
        if (shouldRender && !renderedNotes.has(id)) {
          renderedNotes.add(id);
          renderZoneLastChange.set(id, Date.now());
          changed = true;
        } else if (!shouldRender && renderedNotes.has(id)) {
          renderedNotes.delete(id);
          renderZoneLastChange.set(id, Date.now());
          changed = true;
        }
      }
      pendingRenderUpdates.clear();
      if (changed) {
        renderedNotes = renderedNotes; // trigger Svelte reactivity
      }
    });
  }

  /** Pre-seed the first N items into renderedNotes to avoid initial skeleton flash */
  function preseedRenderedNotes(count: number) {
    const toSeed = events.slice(0, count);
    for (const event of toSeed) {
      renderedNotes.add(event.id);
    }
    renderedNotes = renderedNotes; // trigger reactivity
  }

  // Infinite scroll - automatically load more when user scrolls near bottom
  let loadMoreSentinel: HTMLElement;
  let loadMoreObserver: IntersectionObserver | null = null;

  function setupInfiniteScroll() {
    if (!loadMoreSentinel) return;

    // Clean up existing observer if any
    if (loadMoreObserver) {
      loadMoreObserver.disconnect();
      loadMoreObserver = null;
    }

    const scrollRoot = document.getElementById('app-scroll') || null;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting) return;
        if (!hasMore || loadingMore || loading || sentinelFiredThisFrame) return;

        const cooldownRemaining = loadMoreCooldownUntil - Date.now();
        if (cooldownRemaining > 0) {
          // The sentinel is already intersecting, so no new intersection
          // event will arrive when the cooldown expires — re-check then
          // or pagination strands with hasMore still true.
          setTimeout(() => {
            if (!isDestroyed && loadMoreObserver === observer && loadMoreSentinel?.isConnected) {
              loadMore();
            }
          }, cooldownRemaining + 50);
          return;
        }

        // Fix C: Single-fire per intersection — reset after rAF
        sentinelFiredThisFrame = true;
        requestAnimationFrame(() => {
          if (!isDestroyed) sentinelFiredThisFrame = false;
        });
        loadMore();
      },
      { rootMargin: '400px', root: scrollRoot }
    );

    loadMoreObserver = observer;
    observer.observe(loadMoreSentinel);
  }

  function cleanupInfiniteScroll() {
    if (loadMoreObserver) {
      loadMoreObserver.disconnect();
      loadMoreObserver = null;
    }
  }

  // Setup infinite scroll when sentinel element is available and feed is ready.
  // `!loadingMore` matters: observe() fires an initial callback for the
  // current intersection state, which is what re-triggers pagination after
  // a page that appended nothing (the sentinel never LEFT view, so no new
  // intersection event would ever arrive). Without it, an all-filtered-out
  // page strands the feed with hasMore=true and a dead loader.
  $: if (loadMoreSentinel && hasMore && !loading && !loadingMore && events.length > 0) {
    // Use setTimeout to ensure DOM is ready
    setTimeout(() => {
      setupInfiniteScroll();
    }, 0);
  }

  // Cleanup when hasMore becomes false
  $: if (!hasMore && loadMoreObserver) {
    cleanupInfiniteScroll();
  }

  // ═══════════════════════════════════════════════════════════════
  // UTILITY FUNCTIONS
  // ═══════════════════════════════════════════════════════════════

  const dispatch = createEventDispatcher<{ 'view-reads': void }>();

  // When an author-profile load finishes empty: does the author publish
  // longform (kind 30023, the Reads surface)? The feed itself only
  // queries kinds [1, 6, 1068], so an articles-only cook would other-
  // wise be told they've "never posted". null = probe pending or failed
  // (default copy).
  let authorHasLongform: boolean | null = null;

  // Pagination caps for the longform probe: one page covers nearly all
  // real cases (most authors' newest 30 kind-30023 events decide the
  // question); three pages bound the worst case (a prolific recipe-
  // format longform author) so the empty state never waits on a full
  // relay-history crawl.
  const PROBE_PAGE_SIZE = 30;
  const PROBE_MAX_PAGES = 3;

  // True when an author's top-level feed has resolved to nothing and
  // nothing is hiding posts (no food filter, not muted). The profile
  // page binds this to offer recipe/read previews in place of the bare
  // empty state; ambiguous cases (filter on) stay false.
  export let authorFeedEmpty = false;
  $: authorFeedEmpty =
    !!authorPubkey &&
    authorScope === 'top-level' &&
    !loading &&
    !error &&
    !foodFilterEnabled &&
    events.length === 0 &&
    !$mutedPubkeys.has(authorPubkey);

  // Whether the author has recipes (kind 30023 with recipe tags). The
  // feed only queries kinds [1, 6, 1068], so without this the empty
  // state can't tell a notes-only cook from one who shares recipes
  // instead. The profile page knows from its own recipe fetch.
  export let authorHasRecipes = false;

  // Hide the built-in "All posts / Only Food" row for hosts that render
  // their own toggle elsewhere (the profile page puts it in the tab-bar
  // row so its height never shifts tab content). setFoodFilter stays
  // callable so the host toggle drives the same reload path.
  export let hideFoodToggle = false;

  // Empty-state line for a cook with no standard posts, accurate whether
  // they publish reads only, recipes only, or both.
  $: authorEmptyCopy = authorHasLongform && authorHasRecipes
    ? 'This cook shares recipes and longform reads instead.'
    : authorHasLongform
      ? 'This cook publishes longform reads instead.'
      : 'This cook shares recipes instead.';

  async function probeAuthorLongform(pk: string): Promise<void> {
    authorHasLongform = null;
    try {
      // Pool relay set, identical discovery scope to the profile Reads
      // tab (buildPoolRelaySet: explicit + every pool relay, so an
      // article the Reads tab can find can't probe false here). A local
      // four-relay subset would let the probe miss what the destination
      // tab shows.
      const relaySet = buildPoolRelaySet($ndk);
      if (!relaySet) return;
      // Page past the newest events until a readable longform shows up
      // or relay history is exhausted: recipe-format and moderation-
      // blocked events don't count, so a small first page is not proof
      // of absence (an articles-only cook whose ten newest longforms are
      // recipe-format would otherwise read as "never posted").
      let hasRead = false;
      let until: number | undefined;
      for (let page = 0; page < PROBE_MAX_PAGES && !hasRead; page++) {
        const found = await $ndk.fetchEvents(
          {
            kinds: [30023],
            authors: [pk],
            limit: PROBE_PAGE_SIZE,
            ...(until ? { until } : {})
          },
          { cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
          relaySet
        );
        for (const ev of found) {
          const hasRecipeTag = ev.tags.some(
            (tag) => tag[0] === 't' && RECIPE_TAGS.includes(tag[1]?.toLowerCase() || '')
          );
          if (hasRecipeTag) continue;
          if (typeof validateMarkdownTemplate(ev.content) !== 'string') continue;
          if (isBlockedFromReads(ev)) continue;
          hasRead = true;
          break;
        }
        if (hasRead) break;
        // Oldest event of this page seeds the next page's `until`; a
        // short page means relay history is exhausted.
        const oldest = [...found].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))[0];
        if (!oldest?.created_at || found.size < PROBE_PAGE_SIZE) break;
        until = oldest.created_at - 1;
      }
      // Only commit if the author hasn't changed while the probe ran.
      if (authorPubkey === pk) authorHasLongform = hasRead;
    } catch {
      if (authorPubkey === pk) authorHasLongform = null;
    }
  }

  function sevenDaysAgo(): number {
    return Math.floor(Date.now() / 1000) - SEVEN_DAYS_SECONDS;
  }

  /**
   * Calculate optimal time window for queries
   * - Initial load: 24 hours (fast initial paint)
   * - Pagination: adaptive window based on oldest event
   * - Realtime: since last event
   */
  function calculateTimeWindow(mode: 'initial' | 'pagination' | 'realtime'): {
    since: number;
    until?: number;
  } {
    const now = Math.floor(Date.now() / 1000);

    switch (mode) {
      case 'initial':
        // Following/Replies: 3 days is plenty for active follows (halves relay data).
        // Global/Members: keep 7 days for broader discovery.
        if (filterMode === 'following' || filterMode === 'replies') {
          return { since: now - THREE_DAYS_SECONDS };
        }
        return { since: now - SEVEN_DAYS_SECONDS };

      case 'pagination': {
        // Pagination: larger window based on oldest event. Use the sort
        // time (repost time when present), not the inner created_at, so
        // a repost of an old note doesn't make pagination jump back to
        // the inner timestamp and skip everything between.
        const oldestTime = getEventSortTime(events[events.length - 1]) || now;
        // When previous pages fetched past the feed's oldest event
        // (all-duplicate pages), continue below the floor instead of
        // re-requesting the window those duplicates came from.
        const anchor = paginationFloorTs !== null && paginationFloorTs < oldestTime
          ? paginationFloorTs
          : oldestTime;
        const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
        return {
          since: Math.max(anchor - SEVEN_DAYS_SECONDS, now - THIRTY_DAYS_SECONDS),
          until: anchor - 1
        };
      }

      case 'realtime':
        return { since: lastEventTime > 0 ? lastEventTime + 1 : now - 3600 };

      default:
        return { since: now - ONE_DAY_SECONDS };
    }
  }

  // Compact "X-unit-ago" formatter for note headers (e.g. "10m", "3h",
  // "2d", "1y"). Replaces date-fns' formatDistanceToNow which produced
  // verbose phrases like "about 3 hours ago" that wrapped mid-phrase on
  // mobile and pushed the post-actions menu around.
  function formatTimeAgo(timestamp: number): string {
    const seconds = Math.floor(Date.now() / 1000) - timestamp;
    if (seconds < 60) return 'now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 365) return `${days}d`;
    return `${Math.floor(days / 365)}y`;
  }

  function isImageUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return IMAGE_EXTENSIONS.some((ext) => lower.includes(ext));
  }

  function isVideoUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return (
      VIDEO_EXTENSIONS.some((ext) => lower.includes(ext)) ||
      lower.includes('youtube.com') ||
      lower.includes('youtu.be') ||
      lower.includes('vimeo.com')
    );
  }

  function getImageUrls(event: NDKEvent): string[] {
    const content = event.content || '';
    const urls = content.match(URL_REGEX) || [];
    return urls.filter((url) => isImageUrl(url) || isVideoUrl(url));
  }

  // Memoized version of getImageUrls — avoids re-running regex extraction in template
  const imageUrlCache = new Map<string, string[]>();
  function getImageUrlsCached(event: NDKEvent): string[] {
    const id = event.id;
    if (id) {
      const cached = imageUrlCache.get(id);
      if (cached !== undefined) return cached;
    }
    const result = getImageUrls(event);
    if (id) {
      imageUrlCache.set(id, result);
      if (imageUrlCache.size > 500) {
        const toDelete = Math.max(1, Math.ceil(imageUrlCache.size * 0.1));
        const iterator = imageUrlCache.keys();
        for (let i = 0; i < toDelete; i++) {
          const next = iterator.next();
          if (next.done) break;
          imageUrlCache.delete(next.value);
        }
      }
    }
    return result;
  }

  function getOptimizedImageUrl(url: string, kind: 'single' | 'tile' = 'single'): string {
    return optimizeImageUrl(url, {
      width: kind === 'single' ? 800 : 640,
      quality: 85,
      format: getOptimalFormat()
    });
  }

  function deduplicateText(text: string): string {
    if (!text || text.length < 40) return text;

    // Check if the entire text is duplicated (first half equals second half)
    const trimmed = text.trim();
    const halfLen = Math.floor(trimmed.length / 2);
    if (halfLen > 20) {
      const firstHalf = trimmed.substring(0, halfLen).trim();
      const secondHalf = trimmed.substring(halfLen).trim();
      if (firstHalf === secondHalf) return firstHalf;
    }

    return text;
  }

  function getContentWithoutMedia(content: string): string {
    let cleaned = content
      .replace(URL_REGEX, (url) => {
        return isImageUrl(url) || isVideoUrl(url) ? '' : url;
      })
      .trim();

    return deduplicateText(cleaned);
  }

  const HEX_RE = /^[0-9a-f]+$/i;
  function normalizeEventIdHex(input: string): string | null {
    let s = (input || '').trim();
    if (!s) return null;
    if (s.startsWith('0x') || s.startsWith('0X')) s = s.slice(2);
    if (!HEX_RE.test(s)) return null;
    if (s.length > 64) return null;

    s = s.toLowerCase();

    // Ensure even length (hexToBytes expects pairs)
    if (s.length % 2 === 1) s = `0${s}`;

    // Some clients can drop leading zeros; pad back to 32 bytes (64 hex chars)
    if (s.length < 64) s = s.padStart(64, '0');

    return s.length === 64 ? s : null;
  }

  function decodeToEventIdHex(input: string): string | null {
    const raw = (input || '').trim();
    if (!raw) return null;

    const s = raw.startsWith('nostr:') ? raw.slice('nostr:'.length) : raw;

    if (s.startsWith('note1') || s.startsWith('nevent1')) {
      try {
        const decoded = nip19.decode(s);
        if (decoded.type === 'note') return normalizeEventIdHex(decoded.data as string);
        if (decoded.type === 'nevent')
          return normalizeEventIdHex((decoded.data as any).id as string);
      } catch {
        // Fall through to hex normalization
      }
    }

    return normalizeEventIdHex(s);
  }

  function noteHrefFromEventId(
    input: string | null | undefined,
    relayHint?: string | null
  ): string | null {
    if (!input) return null;
    const id = normalizeEventIdHex(input);
    if (!id) return null;
    try {
      // nevent1 always; the hint (e.g. an e/q tag's relay) rides along.
      return eventIdPath(id, relayHint ? [relayHint] : null);
    } catch {
      return null;
    }
  }

  // The e/q tag whose id matches, and its wss relay hint when it carries one.
  function eventTagRelayHint(event: NDKEvent, id: string | null | undefined): string | undefined {
    if (!event || !id) return undefined;
    const tag = event.tags.find(
      (t) => Array.isArray(t) && (t[0] === 'e' || t[0] === 'q') && normalizeEventIdHex(String(t[1] || '')) === id
    );
    const hint = tag?.[2];
    return typeof hint === 'string' && hint.startsWith('wss://') ? hint : undefined;
  }

  // Click anywhere on a feed card (except on controls, expanded detail
  // surfaces, or while selecting text) to open the single-note view.
  function gotoNoteFromCard(e: MouseEvent, ev: NDKEvent) {
    if (
      e.target instanceof Element &&
      e.target.closest('a, button, input, textarea, [role="button"], [data-stop-card-navigation]')
    ) {
      return;
    }
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
    void openNote(ev);
  }

  // Extract the first quoted note ID from content (for quote reposts)
  function getQuotedNote(
    event: NDKEvent
  ): { id?: string; address?: { kind: number; pubkey: string; identifier: string }; hint?: string } | null {
    try {
      if (!event) return null;

      // First check for q tag (NIP-18 style quote repost); its relay hint
      // rides along so the embed link can carry it. A q tag may also hold
      // an ADDRESS (`kind:pubkey:d`) — how clients quote addressable
      // videos, diVine's 3423x included. Video coordinates come back as
      // `address` for the embed card; any other coordinate falls through
      // to the content scan, as before.
      if (Array.isArray(event.tags)) {
        const qTag = event.tags.find((tag) => Array.isArray(tag) && tag[0] === 'q');
        const qRef = qTag?.[1] ? String(qTag[1]) : '';
        const qHint =
          typeof qTag?.[2] === 'string' && qTag[2].startsWith('wss://') ? qTag[2] : undefined;
        const coordinate = parseCoordinate(qRef);
        if (coordinate && isAddressableVideoKind(coordinate.kind)) {
          return { address: coordinate, hint: qHint };
        }
        const qId = qRef ? decodeToEventIdHex(qRef) : null;
        if (qId) return { id: qId, hint: eventTagRelayHint(event, qId) };
      }
      if (!event.content) return null;

      // Then check for nostr:nevent1 or nostr:note1 in content
      // Use a fresh regex each time to avoid lastIndex issues
      const regex =
        /nostr:(nevent1[023456789acdefghjklmnpqrstuvwxyz]+|note1[023456789acdefghjklmnpqrstuvwxyz]+)/;
      const match = event.content.match(regex);
      if (match && match[1]) {
        const id = decodeToEventIdHex(match[1]);
        if (id) {
          // An nevent's own relay hint rides along, as the q-tag hint does.
          const hint = parseEventRef(match[1])?.hints[0];
          return hint ? { id, hint } : { id };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  // Check if an event has a quoted note (but is not a reply)
  function hasQuotedNote(event: NDKEvent): boolean {
    try {
      // Don't show quote embed if it's already a reply (to avoid double embeds)
      if (isReply(event)) return false;
      return getQuotedNote(event) !== null;
    } catch {
      return false;
    }
  }

  // Get content without the quoted note reference (so it doesn't render as inline embed)
  function getContentWithoutQuote(content: string): string {
    try {
      return stripQuotedNoteReferences(content);
    } catch {
      return content || '';
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // CONTENT FILTERING
  // ═══════════════════════════════════════════════════════════════

  // Memoization cache for contentContainsFoodWords — avoids redundant regex on same content
  // Bounded to 1000 entries to prevent unbounded memory growth
  const foodWordResultCache = new Map<string, boolean>();

  function contentContainsFoodWords(content: string): boolean {
    if (!content) return false;

    // Evict oldest entries in a small batch if cache is full to avoid frequent single-entry evictions
    if (foodWordResultCache.size > 1000) {
      const keys = foodWordResultCache.keys();
      const targetSize = 900; // keep ~10% headroom under the max size
      while (foodWordResultCache.size > targetSize) {
        const next = keys.next();
        if (next.done) break;
        foodWordResultCache.delete(next.value);
      }
    }

    // Check memoization cache first
    const cached = foodWordResultCache.get(content);
    if (cached !== undefined) return cached;

    // Normalize content - replace newlines/whitespace with single spaces for better matching
    const normalizedContent = content.replace(/\s+/g, ' ').trim();

    // Exclude posts containing "root" as a standalone word (not part of other words)
    if (/\broot\b/i.test(normalizedContent)) {
      foodWordResultCache.set(content, false);
      return false;
    }

    // Check for food-related hashtags first (strong signal)
    if (FOOD_HASHTAG_REGEX.test(normalizedContent)) {
      foodWordResultCache.set(content, true);
      return true;
    }

    // Count hard and soft word matches
    // Reset regex lastIndex before matching (since we use 'g' flag)
    HARD_FOOD_REGEX.lastIndex = 0;
    SOFT_FOOD_REGEX.lastIndex = 0;

    const hardMatches = normalizedContent.match(HARD_FOOD_REGEX) ?? [];
    const softMatches = normalizedContent.match(SOFT_FOOD_REGEX) ?? [];
    const hardCount = hardMatches.length;
    const softCount = softMatches.length;

    // Macro exclusion: "excluding food and energy" is a common economics phrase
    if (MACRO_EXCLUDING_FOOD_ENERGY_REGEX.test(normalizedContent)) {
      // Only allow if there's a strong signal beyond just the word "food"
      if (hardCount === 0 && softCount < 2) {
        foodWordResultCache.set(content, false);
        return false;
      }
    }

    // Include if at least 1 hard match
    if (hardCount >= 1) {
      foodWordResultCache.set(content, true);
      return true;
    }

    // Include if at least 2 soft matches
    if (softCount >= 2) {
      foodWordResultCache.set(content, true);
      return true;
    }

    // Not enough food signals
    foodWordResultCache.set(content, false);
    return false;
  }

  function getHashtagCount(event: NDKEvent): number {
    return countHashtags(event.content || '', event.tags);
  }

  // Cache muted users to avoid repeated localStorage parsing
  let cachedMutedUsers: string[] | null = null;
  let cachedMutedUsersKey: string | null = null;

  function getMutedUsers(): string[] {
    if (!$userPublickey) return [];

    // Return cached value if user hasn't changed
    if (cachedMutedUsersKey === $userPublickey && cachedMutedUsers !== null) {
      return cachedMutedUsers;
    }

    cachedMutedUsers = readDeviceMutes($userPublickey);
    cachedMutedUsersKey = $userPublickey;
    return cachedMutedUsers;
  }

  // Invalidate muted users cache when needed (call after mute/unmute actions)
  export function invalidateMutedUsersCache() {
    cachedMutedUsers = null;
    cachedMutedUsersKey = null;
  }

  // Memoization cache for the food-only shouldIncludeEvent — keyed by event.id.
  // Mutes/hellthread live in passesFeedFilters (always-on), not here, so this
  // cache does not encode mute state and does not need clearing on unmute.
  // Cleared when the signed-in user changes (see reactive block below).
  const includeEventCache = new Map<string, boolean>();

  function shouldIncludeEvent(event: NDKEvent): boolean {
    // Food-test memoization only — stable per event for a given user session.
    const eventId = event.id;
    if (eventId) {
      const cached = includeEventCache.get(eventId);
      if (cached !== undefined) return cached;
    }

    const result = _shouldIncludeEventUncached(event);

    // Store in cache
    if (eventId) {
      includeEventCache.set(eventId, result);
      // Prevent unbounded growth — when limit is exceeded, evict oldest 200
      // entries in one batch so evictions are infrequent (~every 200 inserts).
      if (includeEventCache.size > 2000) {
        const iter = includeEventCache.keys();
        for (let i = 0; i < 200; i++) {
          const key = iter.next().value;
          if (key !== undefined) includeEventCache.delete(key);
        }
      }
    }

    return result;
  }

  function _shouldIncludeEventUncached(event: NDKEvent): boolean {
    // For NIP-18 reposts (kind 6), the food test needs the underlying note.
    // If we can't expand the inner event, drop the repost. Mutes are enforced
    // separately in passesFeedFilters so this stays strictly food-only.
    if (event.kind === 6) {
      const inner = expandRepostEvent(event);
      if (!inner) return false;
      return _shouldIncludeEventUncached(inner);
    }

    // Client-side filtered results: notes without hashtags that contain food words
    // These are discovered through client-side filtering
    if ((event as any)._fromNip50Search) {
      // Only check hashtag spam, not content (content already validated by client-side filter)
      const hashtagCount = getHashtagCount(event);
      if (hashtagCount > MAX_HASHTAGS) {
        return false;
      }
      return true;
    }

    // Regular events: check for food content or hashtags
    const content = event.content || '';
    const contentHasFood = contentContainsFoodWords(content);
    const hasFoodHashtag = event.tags.some(
      (tag) =>
        Array.isArray(tag) && tag[0] === 't' && FOOD_HASHTAGS.includes(tag[1]?.toLowerCase() || '')
    );

    if (!contentHasFood && !hasFoodHashtag) {
      return false;
    }

    // Check hashtag spam. This one stays inside the food test on purpose: it is
    // a curation call we made, with no setting and no string promising it, so it
    // applies only where the food guess is in scope.
    const hashtagCount = getHashtagCount(event);
    if (hashtagCount > MAX_HASHTAGS) {
      return false;
    }

    return true;
  }

  // ─── Feed policy ─────────────────────────────────────────────
  // Two different kinds of rule live here, and the difference decides scope:
  // an instruction the member gave us (a control, a stored value, or a live
  // string promising it) applies wherever that member reads; a curation
  // heuristic we chose applies only where our guess is in scope.
  // Mutes and the hellthread threshold are the first kind — they always run.
  // The food test and MAX_HASHTAGS are the second — they run only where the
  // food filter is active for the current view.

  /**
   * Does the member's mute list hide this event? Covers pubkey, word, tag and
   * thread mutes — the full NIP-51 list merged with the legacy localStorage
   * one (see muteListStore). A kind 6 repost is judged by the note it carries
   * and by who reposted it.
   */
  // The mute list arrives after the first posts are on screen (it is
  // fetched after NDK connects): drop what it hides from the list already
  // rendered, and again whenever it changes (a mute from a profile sheet).
  // The same for a post deleted here, which relays can still return.
  $: if (($muteListStore.muteList || $hiddenPosts.size) && events.length) {
    const kept = withoutHidden(events);
    if (kept !== events) events = kept;
  }

  /**
   * The list without what is deleted or muted. A note shown as a muted
   * person's repost stays if we have it another way: the note itself, or a
   * repost by someone who isn't muted. If we don't yet, it is forgotten, so
   * that a later copy can show it. Returns the same list when nothing goes.
   */
  function withoutHidden(list: NDKEvent[]): NDKEvent[] {
    let changed = false;
    let swapped = false;
    const kept: NDKEvent[] = [];
    for (const event of list) {
      if (!isDeleted(event) && !isMuted(event)) {
        kept.push(event);
        continue;
      }
      changed = true;
      if (isDeleted(event) || isNoteMuted(event)) continue;
      const copy = noteCopies.find(event.id, (e) => !isDeleted(e) && !isMuted(e));
      if (copy) {
        kept.push(copy);
        swapped = true;
      } else {
        seenEventIds.delete(event.id);
      }
    }
    if (!changed) return list;
    // A copy has its own time: the note's, or the other repost's.
    return swapped ? kept.sort((a, b) => getEventSortTime(b) - getEventSortTime(a)) : kept;
  }

  /** Deleted on this device, or a repost of something that was. */
  function isDeleted(event: NDKEvent): boolean {
    return (
      $hiddenPosts.has(event.id) ||
      (event.kind === 6 && event.tags.some((t) => t[0] === 'e' && $hiddenPosts.has(t[1])))
    );
  }

  function isMuted(event: NDKEvent): boolean {
    if (!$userPublickey) return false;

    const muteList = $muteListStore.muteList;
    if (!muteList) return false;

    if (event.kind === 6) {
      const inner = expandRepostEvent(event);
      // An unexpandable repost has nothing to check against the mute list;
      // the food test is what drops it.
      if (!inner) return false;
      return isMuted(inner);
    }

    const repostedBy = getRepostedBy(event);
    return isNoteMuted(event) || (!!repostedBy && isPubkeyMuted(muteList, repostedBy));
  }

  /** Muted for the note itself (author, words, tags, thread), whoever reposted it. */
  function isNoteMuted(event: NDKEvent): boolean {
    return isEventMutedBy($muteListStore.muteList, {
      id: event.id,
      pubkey: getAuthorKey(event),
      content: event.content,
      tags: event.tags
    });
  }

  /**
   * Does the member's hellthread threshold hide this event? Set in /settings,
   * where the copy promises it with no scope qualifier ("Hide notes with too
   * many mentions… Set to 0 to disable"), and the notification path already
   * applies it unconditionally — so the feed applies it wherever the member
   * reads, not only inside the food test. A kind 6 repost is judged by the
   * note it carries, same as mutes.
   */
  function isHellthread(event: NDKEvent): boolean {
    if (event.kind === 6) {
      const inner = expandRepostEvent(event);
      if (!inner) return false;
      return isHellthread(inner);
    }

    return isHellthreadNote(event);
  }

  /**
   * Does the food test apply to what is on screen right now?
   *  - Global Food: always. The tab carries the food promise in its own name
   *    and renders no toggle.
   *  - Members: never.
   *  - Following / Replies / profile: whatever the member chose.
   *
   * Reactive so the empty state can read it directly.
   */
  $: foodFilterActive =
    filterMode === 'members'
      ? false
      : filterMode === 'global' && !authorPubkey
        ? true
        : foodFilterEnabled;

  /**
   * Is the "Only Food" switch on screen? The empty state may only say "turn it
   * off above" where there is something above to turn off.
   */
  $: foodToggleVisible =
    filterMode === 'following' || filterMode === 'replies' || Boolean(authorPubkey);

  /**
   * 'global' without an author: posts from anyone. No page shows that any more,
   * so it asks for nothing and shows nothing. Every path that loads posts checks
   * this first.
   */
  function isAnyoneFeed(): boolean {
    return filterMode === 'global' && !authorPubkey;
  }

  /** The one question every feed path asks before showing an event. */
  function passesFeedFilters(event: NDKEvent): boolean {
    if (isAnyoneFeed()) return false;
    // Every tab and profile. New events are dropped before they get here; this
    // catches the ones an earlier visit saved in the browser.
    if (isBlockedEvent(event)) return false;
    // Temporary stopgap — remove when curated feed replaces OnlyFood.
    // Global Food only (not Following/Replies/Members/profile).
    if (
      filterMode === 'global' &&
      !authorPubkey &&
      !passesOnlyFoodStopgap(event, event.kind === 6 ? expandRepostEvent(event) : null)
    ) {
      return false;
    }
    if (isMuted(event)) return false;
    if (isHellthread(event)) return false;
    if (!foodFilterActive) return true;
    return shouldIncludeEvent(event);
  }

  /**
   * Set the "Only Food" toggle and reload. Shared by the switch above the feed
   * and by the "Show all posts" button in the empty state, so the control the
   * empty state points at is the control it flips.
   */
  export function setFoodFilter(enabled: boolean) {
    foodFilterEnabled = enabled;
    foodFilterSetting.setEnabled(enabled);
    forgetSeen();
    paginationFloorTs = null;
    events = [];
    loadFoodstrFeed(false);
  }

  // ═══════════════════════════════════════════════════════════════
  // CACHING
  // ═══════════════════════════════════════════════════════════════

  async function cacheEvents() {
    if (typeof window === 'undefined' || events.length === 0) return;

    try {
      // Store in IndexedDB for better performance and capacity
      const eventStore = getEventStore();
      // Not reposts: only the note would be saved, without who reposted it, and
      // it would come back past a mute of that person.
      // Not Pantry posts: the copy wouldn't say so, and other tabs read this store.
      const own = events.filter((e) => !getRepostedBy(e) && !isPantryOnly(e));
      await eventStore.storeEvents(own.slice(0, 100), 10 * 60 * 1000); // 10 min TTL
    } catch {
      // Cache write failed - non-critical
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // INSTANT CACHE (Stale-While-Revalidate)
  // ═══════════════════════════════════════════════════════════════
  // localStorage-based cache keyed by filterMode and user for instant UI paint

  // Cache format/behavior version. v2: tab-switch race fix — pre-v2 entries
  // could contain another tab's events (wrong-tab writes), so all clients
  // must discard them on first load after deploy. v3: reposts are opened in a
  // new way. v4: Following and Replies could hold posts from people the reader
  // doesn't follow. Bump again whenever cached entries from a previous release can no
  // longer be trusted.
  const INSTANT_CACHE_VERSION = 4;
  const INSTANT_CACHE_PREFIX = `foodstr_instant_v${INSTANT_CACHE_VERSION}_`;
  // Matches every instant-cache key ever written (the unversioned pre-v2 era
  // used 'foodstr_instant_<mode>_<user>'; versioned eras nest under it too).
  const INSTANT_CACHE_LEGACY_PREFIX = 'foodstr_instant_';
  const INSTANT_CACHE_MAX_EVENTS = 100;
  const INSTANT_CACHE_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

  /**
   * Delete instant-cache entries from any earlier cache version (storage
   * hygiene — old entries are unreadable by design since reads only use the
   * current versioned prefix, but they must not linger in localStorage).
   */
  function purgeLegacyInstantCaches() {
    if (typeof window === 'undefined') return;
    try {
      const staleKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(INSTANT_CACHE_LEGACY_PREFIX) && !k.startsWith(INSTANT_CACHE_PREFIX)) {
          staleKeys.push(k);
        }
      }
      for (const k of staleKeys) {
        localStorage.removeItem(k);
      }
      if (staleKeys.length > 0) {
        console.log(`[Feed] Purged ${staleKeys.length} legacy instant-cache entries`);
      }
    } catch {
      // localStorage unavailable — nothing to purge
    }
  }

  /**
   * Get cache key for current mode and user
   */
  function getInstantCacheKey(mode: string): string {
    const userKey = $userPublickey || 'anon';
    return `${INSTANT_CACHE_PREFIX}${mode}_${userKey}`;
  }

  /**
   * Load events from instant cache (synchronous for immediate UI)
   */
  function loadFromInstantCache(mode: string): { events: any[]; timestamp: number } | null {
    if (typeof window === 'undefined') return null;

    try {
      const key = getInstantCacheKey(mode);
      const stored = localStorage.getItem(key);
      if (!stored) return null;

      const { events: rawEvents, timestamp } = JSON.parse(stored);
      if (typeof timestamp !== 'number') return null;

      // Expire old caches
      if (Date.now() - timestamp > INSTANT_CACHE_MAX_AGE_MS) {
        try {
          localStorage.removeItem(key);
        } catch {
          // ignore
        }
        return null;
      }

      if (!rawEvents || !Array.isArray(rawEvents) || rawEvents.length === 0) {
        return null;
      }

      return { events: rawEvents, timestamp };
    } catch {
      return null;
    }
  }

  /**
   * Save events to instant cache
   * Handles localStorage quota errors by clearing old caches
   */
  function saveToInstantCache(mode: string, eventsToCache: NDKEvent[]) {
    if (typeof window === 'undefined' || eventsToCache.length === 0) return;

    try {
      const key = getInstantCacheKey(mode);
      // Store only essential event data (not full NDKEvent instances)
      // Not Pantry posts: the copy wouldn't say so after a reload.
      const own = eventsToCache.filter((e) => !isPantryOnly(e));
      const rawEvents = own.slice(0, INSTANT_CACHE_MAX_EVENTS).map((e) => ({
        id: e.id,
        pubkey: e.pubkey,
        content: e.content,
        created_at: e.created_at,
        kind: e.kind,
        tags: e.tags,
        sig: e.sig,
        _repostedBy: (e as any)._repostedBy,
        _repostId: (e as any)._repostId,
        _repostCreatedAt: (e as any)._repostCreatedAt,
        author: e.author
          ? {
              hexpubkey: e.author.hexpubkey,
              profile: e.author.profile
            }
          : null
      }));

      const data = JSON.stringify({
        events: rawEvents,
        timestamp: Date.now()
      });

      try {
        localStorage.setItem(key, data);
      } catch (quotaError) {
        // localStorage might be full - try to clear old instant caches
        try {
          const keysToRemove: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(INSTANT_CACHE_PREFIX) && k !== key) {
              keysToRemove.push(k);
            }
          }
          // Remove other instant caches to make room
          for (const k of keysToRemove) {
            localStorage.removeItem(k);
          }
          // Retry
          localStorage.setItem(key, data);
        } catch {
          // Still failed - give up silently
        }
      }
    } catch {
      // localStorage unavailable - silent fail
    }
  }

  /**
   * Convert raw cached event to NDKEvent-like object
   */
  function hydrateFromCache(rawEvent: any): any {
    // Return a minimal event object that works with our display code
    return {
      ...rawEvent,
      author: rawEvent.author
        ? {
            hexpubkey: rawEvent.author.hexpubkey,
            profile: rawEvent.author.profile
          }
        : null
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // RELAY FETCHING
  // ═══════════════════════════════════════════════════════════════

  /**
   * Fetch events from relays.
   *
   * @param filter - NDK filter for the query
   * @param relayUrls - Relay URLs to fetch from
   * @param timeoutMs - Timeout in milliseconds
   * @param skipCache - Skip NDK cache (important for members feeds)
   * @param useTemporaryRelaySet - If true, creates temporary relay connections (use for private/discovery relays not in default pool)
   */
  async function fetchFromRelays(
    filter: any,
    relayUrls: string[],
    timeoutMs: number = SUBSCRIPTION_TIMEOUT_MS,
    skipCache: boolean = false,
    useTemporaryRelaySet: boolean = false
  ): Promise<NDKEvent[]> {
    const normalizedUrls = relayUrls.map(normalizeRelayUrl);
    console.log(
      `[fetchFromRelays] Starting fetch from ${normalizedUrls.join(', ')} (timeout: ${timeoutMs}ms, skipCache: ${skipCache}, temporary: ${useTemporaryRelaySet})`
    );

    try {
      // Ensure NDK is connected before fetching
      await ensureNdkConnected();

      const timeoutPromise = new Promise<NDKEvent[]>((_, reject) =>
        setTimeout(() => reject(new Error('Timeout')), timeoutMs)
      );

      // Build fetch options - skip cache if requested (important for members feeds)
      const fetchOpts = skipCache
        ? { cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY }
        : undefined;

      const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');

      // Create relay set - third parameter controls temporary connections:
      // true = create temporary connections if relay not in pool (for private/discovery relays)
      // false = only use relays already connected in pool (no WebSocket errors)
      const relaySet = NDKRelaySet.fromRelayUrls(normalizedUrls, $ndk, useTemporaryRelaySet);

      // Log relay set details
      console.log(`[fetchFromRelays] RelaySet created with ${relaySet.relays?.size || 0} relays`);

      const eventsPromise = $ndk.fetchEvents(filter, fetchOpts, relaySet);

      // Race between fetchEvents and timeout
      const events = await Promise.race([eventsPromise, timeoutPromise]);
      const eventArray = Array.from(events);
      console.log(`[fetchFromRelays] fetchEvents returned ${eventArray.length} events`);
      return eventArray;
    } catch (err: any) {
      console.warn(`[fetchFromRelays] fetchEvents failed:`, err.message);

      if (err.message === 'Timeout') {
        console.warn(`[fetchFromRelays] Request timed out after ${timeoutMs}ms`);
        return [];
      }

      // Fallback to subscription if fetchEvents fails
      console.log(`[fetchFromRelays] Falling back to subscription approach...`);
      const { NDKRelaySet: NDKRelaySetFallback } = await import('@nostr-dev-kit/ndk');
      const relaySetFallback = NDKRelaySetFallback.fromRelayUrls(
        normalizedUrls,
        $ndk,
        useTemporaryRelaySet
      );

      return new Promise((resolve) => {
        const fetchedEvents: NDKEvent[] = [];
        const seenIds = new Set<string>();
        let resolved = false;

        // Skip cache in fallback subscription too if requested
        const sub = $ndk.subscribe(
          filter,
          {
            closeOnEose: true,
            ...(skipCache && { cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY })
          },
          relaySetFallback
        );

        sub.on('event', (event: NDKEvent) => {
          console.log(`[fetchFromRelays] Subscription received event: ${event.id}`);
          if (event.id && !seenIds.has(event.id)) {
            seenIds.add(event.id);
            fetchedEvents.push(event);
          }
        });

        sub.on('eose', () => {
          console.log(
            `[fetchFromRelays] Subscription EOSE received, ${fetchedEvents.length} events collected`
          );
          if (!resolved) {
            resolved = true;
            sub.stop();
            resolve(fetchedEvents);
          }
        });

        setTimeout(() => {
          if (!resolved) {
            console.warn(
              `[fetchFromRelays] Subscription timeout after ${timeoutMs}ms, ${fetchedEvents.length} events collected`
            );
            resolved = true;
            sub.stop();
            resolve(fetchedEvents);
          }
        }, timeoutMs);
      });
    }
  }

  // Fetch recent notes and filter client-side for notes without hashtags
  // This is a discovery function that benefits from temporary relay connections
  async function fetchNotesWithoutHashtags(sinceTimestamp: number): Promise<NDKEvent[]> {
    const filter = {
      kinds: [1, 6, 1068],
      limit: 300, // Increased limit for better discovery
      since: sinceTimestamp
    };

    try {
      // Ensure NDK is connected before fetching
      await ensureNdkConnected();

      const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
      // Query from multiple relay pools in parallel for maximum discovery
      // Use temporary relay set for discovery (this is the only place we need it)
      const allRelays = [...RELAY_POOLS.fallback, ...RELAY_POOLS.discovery].map(normalizeRelayUrl);
      const relaySet = NDKRelaySet.fromRelayUrls(
        allRelays,
        $ndk,
        true // Create temporary connections for discovery
      );

      const timeoutPromise = new Promise<NDKEvent[]>((_, reject) =>
        setTimeout(() => reject(new Error('Timeout')), 10000)
      );

      const eventsPromise = $ndk.fetchEvents(filter, undefined, relaySet);
      const events = await Promise.race([eventsPromise, timeoutPromise]);
      const eventArray = Array.from(events);

      // Filter for notes without food hashtags that contain food words
      // We want maximum discovery, but still need to filter for food-related content
      const notesWithoutHashtags = eventArray.filter((event: NDKEvent) => {
        // Exclude notes with food hashtags (already covered by hashtag filter)
        const hasFoodHashtag = event.tags.some(
          (tag) =>
            Array.isArray(tag) &&
            tag[0] === 't' &&
            FOOD_HASHTAGS.includes(tag[1]?.toLowerCase() || '')
        );

        if (hasFoodHashtag) return false;

        // Include notes that contain food words (client-side filtering for food-related content)
        const content = event.content || '';
        return contentContainsFoodWords(content);
      });

      // Mark as from client-side filtering
      notesWithoutHashtags.forEach((event) => {
        (event as any)._fromNip50Search = true;
      });

      return notesWithoutHashtags;
    } catch {
      return [];
    }
  }

  // Returns the pubkey of the user who reposted this event, if it's a repost.
  function getRepostedBy(event: NDKEvent): string | null {
    return (event as any)._repostedBy || null;
  }

  // The effective sort timestamp for an event — repost time when present,
  // otherwise the event's own created_at. Used wherever pagination/time-
  // window math needs to agree with `dedupeAndSort`'s ordering, so that
  // a repost of an old note doesn't drag pagination back through the
  // ancient inner timestamp.
  function getEventSortTime(event: NDKEvent | null | undefined): number {
    if (!event) return 0;
    return (event as any)._repostCreatedAt || event.created_at || 0;
  }

  // Author pubkey for filters/mute checks. NDKUser.hexpubkey THROWS
  // ("npub not set") when the user object was built without a pubkey —
  // reachable through synthetic expanded-repost events — so never read
  // it bare; fall back to the event's own pubkey field.
  function getAuthorKey(event: NDKEvent): string {
    try {
      return event.author?.hexpubkey || event.pubkey || '';
    } catch {
      return event.pubkey || '';
    }
  }

  function applyRepostMetadata(sourceEvent: NDKEvent, expandedEvent: NDKEvent): NDKEvent {
    (expandedEvent as any)._repostedBy = sourceEvent.pubkey;
    (expandedEvent as any)._repostId = sourceEvent.id;
    (expandedEvent as any)._repostCreatedAt = sourceEvent.created_at;
    return keepPantrySource(sourceEvent, expandedEvent);
  }

  // Build an NDKEvent from the note a kind:6 is about.
  // Returns null if it isn't a usable kind:1/1068 event.
  function buildExpandedEmbeddedRepostEvent(event: NDKEvent, inner: any): NDKEvent | null {
    if (!inner || typeof inner !== 'object' || !inner.id) return null;
    if (inner.kind !== 1 && inner.kind !== 1068) return null;
    // Without a real author pubkey the synthetic event's NDKUser throws
    // "npub not set" on the first .author?.hexpubkey read (e.g. the mute
    // filter), which killed entire feed loads. Drop unattributable
    // reposts instead.
    if (typeof inner.pubkey !== 'string' || !inner.pubkey) return null;

    const innerEvent = new NDKEvent($ndk, inner);
    innerEvent.id = inner.id;
    innerEvent.pubkey = inner.pubkey;
    innerEvent.kind = inner.kind;
    innerEvent.content = inner.content || '';
    innerEvent.tags = Array.isArray(inner.tags) ? inner.tags : [];
    innerEvent.created_at = inner.created_at;
    innerEvent.sig = inner.sig;

    return applyRepostMetadata(event, innerEvent);
  }

  // Expand a NIP-18 kind 6 repost into its underlying kind 1/1068 event,
  // carrying repost metadata so the feed can render a "Reposted by" header.
  // Uses the signed copy inside it. Some clients publish reposts without one,
  // so then the original is asked for by its id: null for now, and
  // showFoundRepost lets the repost in once the note is here. Also null for
  // kinds the feed doesn't show.
  function expandRepostEvent(event: NDKEvent): NDKEvent | null {
    if (event.kind !== 6) return event;
    const note = signedCopy(event) ?? repostOriginals.get(event);
    return note && buildExpandedEmbeddedRepostEvent(event, note);
  }

  /**
   * The note of a repost that had to wait is here: let the repost in as if it
   * had just come live. The view's own rules first; the live handler does the
   * mutes and the food test.
   */
  function showFoundRepost(repost: NDKEvent) {
    const note = expandRepostEvent(repost);
    if (isDestroyed || !note) return;
    if (authorPubkey ? authorScope === 'replies' : filterMode === 'global' && isReply(note)) return;
    const people = [repost.pubkey, note.pubkey];
    if (people.some((p) => getMutedUsers().includes(p))) return;
    if (
      !authorPubkey &&
      filterMode === 'global' &&
      people.some((p) => followedPubkeysForRealtime.includes(p))
    ) {
      return;
    }
    // Both were decided while the note was missing.
    includeEventCache.delete(repost.id);
    seenEventIds.delete(repost.id);
    if ((repost.created_at ?? 0) < listOpenedAt) olderReposts.add(repost.id);
    handleRealtimeEvent(repost);
  }

  function isOlderRepost(event: NDKEvent): boolean {
    return olderReposts.has((event as any)._repostId);
  }

  /**
   * Puts the older reposts that belong below the screen there, each above the
   * first post older than itself, and gives back the others. The rest keeps its
   * order: a page from `loadMore` can be out of order, and sorting the list
   * would move what is on screen.
   */
  function placeBelowScreen(batch: NDKEvent[]): NDKEvent[] {
    const bottom =
      scrollTarget instanceof HTMLElement
        ? scrollTarget.getBoundingClientRect().bottom
        : window.innerHeight;
    const reached = new Set<string>();
    for (const { eventId, node } of renderEnterTargets.values()) {
      if (node.getBoundingClientRect().top < bottom) reached.add(eventId);
    }
    const list = [...events];
    // Older than every post down to the lowest one on screen, so it lands below.
    const start = list.map((e) => reached.has(e.id)).lastIndexOf(true) + 1;
    const lowest = Math.min(...list.slice(0, start).map(getEventSortTime));
    const others: NDKEvent[] = [];
    for (const event of batch) {
      const time = getEventSortTime(event);
      if (!isOlderRepost(event) || time >= lowest) {
        others.push(event);
        continue;
      }
      keepCopy(event);
      // A refresh can have added it while it waited: the one in the list stays.
      if (list.some((e) => e.id === event.id)) continue;
      const next = list.findIndex((e) => getEventSortTime(e) < time);
      list.splice(next < 0 ? list.length : next, 0, event);
    }
    if (list.length > events.length) events = list;
    return others;
  }

  /**
   * Is this the first copy of its note? Then its id is taken; if not, the copy
   * is kept aside. The last test in a filter, so that a copy this view doesn't
   * show never takes the id. It covers copies in the same page too: the same id
   * twice in `events` makes Svelte's keyed each throw, which stops the feed.
   */
  function isFirstCopy(event: NDKEvent): boolean {
    if (seenEventIds.has(event.id)) {
      if (event.kind !== 6) keepCopy(event);
      return false;
    }
    seenEventIds.add(event.id);
    return true;
  }

  function dedupeAndSort(eventList: NDKEvent[]): NDKEvent[] {
    // Dedup *within the input* via a local set. The previous implementation
    // consulted module-level seenEventIds, which wiped the feed for callers
    // (runContentRefresh, fetchFreshAndMerge, loadPendingPosts) that prepend
    // new events onto the existing events array after marking them seen —
    // every event in the input was already "seen" and got dropped.
    // seenEventIds is still populated as a side effect so downstream realtime
    // handlers can dedup incoming events against the initial batch.
    const seen = new Set<string>();
    const unique: NDKEvent[] = [];

    for (const raw of eventList) {
      const event = raw.kind === 6 ? expandRepostEvent(raw) : raw;
      if (!event || !event.id) continue;
      // Every copy, the one returned too: some callers only save the result, and
      // the copy on screen is another one.
      keepCopy(event);
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      seenEventIds.add(event.id);
      unique.push(event);
    }

    // Sort by repost time when present (so a reposted note surfaces with the repost),
    // otherwise by the event's own created_at.
    return unique.sort((a, b) => {
      const aTime = (a as any)._repostCreatedAt || a.created_at || 0;
      const bTime = (b as any)._repostCreatedAt || b.created_at || 0;
      return bTime - aTime;
    });
  }

  // ═══════════════════════════════════════════════════════════════
  // MAIN LOAD FUNCTION
  // ═══════════════════════════════════════════════════════════════

  // Track if a load is in progress to prevent race conditions
  let loadInProgress = false;
  // Identity of the most recent load. Each loadFoodstrFeed call takes a fresh
  // id; an in-flight load whose id no longer matches has been superseded by a
  // newer load (tab switch) and must not write events, caches, or UI state.
  let currentLoadId = 0;
  // The filterMode the in-flight load is running for. Used to distinguish a
  // same-feed duplicate call (skip, original guard behavior) from a cross-feed
  // call (supersede and proceed).
  let loadingMode: typeof filterMode | null = null;

  /**
   * Check if results are stale (relay generation changed during async operation).
   * If stale, results should be discarded to avoid mixing data from different relay sets.
   */
  function isStaleResult(capturedGeneration: number): boolean {
    const currentGen = getCurrentRelayGeneration();
    if (currentGen !== capturedGeneration) {
      console.log(
        `[Feed] Stale result detected: captured gen=${capturedGeneration}, current gen=${currentGen}`
      );
      return true;
    }
    return false;
  }

  /**
   * Combined staleness check for loadFoodstrFeed checkpoints. A load is stale
   * when (a) a newer load superseded it, (b) the filterMode prop changed from
   * the mode it started for, or (c) the relay set was switched. Must be
   * consulted after every await, before any write to events/caches/UI state.
   */
  function isLoadStale(
    myLoadId: number,
    startMode: typeof filterMode,
    capturedGeneration: number
  ): boolean {
    if (myLoadId !== currentLoadId) {
      console.log(`[Feed] Discarding superseded load #${myLoadId} (current is #${currentLoadId})`);
      return true;
    }
    if (filterMode !== startMode) {
      console.log(`[Feed] Discarding load started for ${startMode} (now on ${filterMode})`);
      return true;
    }
    return isStaleResult(capturedGeneration);
  }

  /**
   * Whose saved posts this view may show before the relays answer. The store is
   * shared by every tab and profile, so without a name to look for there is
   * nothing to show from it.
   */
  function savedPostAuthors(): string[] {
    if (authorPubkey) return [authorPubkey];
    const follows = filterMode === 'following' || filterMode === 'replies';
    return follows && $userPublickey ? followedPubkeysForRealtime : [];
  }

  async function loadFoodstrFeed(useCache = true) {
    if (isAnyoneFeed()) {
      // Also ends a load that is still running for another tab.
      currentLoadId++;
      loadInProgress = false;
      loadingMode = null;
      stopSubscriptions();
      events = [];
      pendingNewEvents = [];
      showNewPostsButton = false;
      hasMore = false;
      loading = false;
      error = false;
      return;
    }

    // Same-feed duplicate calls still skip (original purpose of the guard:
    // onMount + reactive statement both firing for the same feed). A call for
    // a DIFFERENT feed supersedes the in-flight load instead — bumping
    // currentLoadId below makes the old load fail its next isLoadStale
    // checkpoint, so its results are discarded (latest-wins).
    if (loadInProgress) {
      if (loadingMode === filterMode) {
        console.log('[Feed] Load already in progress, skipping duplicate call');
        return;
      }
      console.log(`[Feed] Superseding in-flight load (${loadingMode} → ${filterMode})`);
    }

    const myLoadId = ++currentLoadId;
    const startMode = filterMode;
    // Capture relay generation at start - used to detect stale results
    const loadGeneration = getCurrentRelayGeneration();

    loadInProgress = true;
    loadingMode = filterMode;

    try {
      // For members mode, never use cache to ensure only target relay content
      if (filterMode === 'members') {
        useCache = false;
        console.log(
          `[Feed] ${filterMode} mode: Cache disabled to ensure only ${filterMode} relay content`
        );
      }

      // Step 1: Try IndexedDB cache rehydration for instant paint
      const savedAuthors = savedPostAuthors();
      if (useCache && savedAuthors.length > 0) {
        const eventStore = getEventStore();
        const timeWindow = calculateTimeWindow('initial');

        // Build filter for cache lookup. Profile views also rehydrate
        // cached kind-1111 comments so a fresh Replies tab paints instantly.
        const cacheFilter: any = {
          kinds: authorPubkey ? [1, 6, 1068, 1111] : [1, 6, 1068],
          since: timeWindow.since,
          authors: savedAuthors,
          limit: 50
        };

        const cachedEvents = await eventStore.loadEvents(cacheFilter);

        // Check for stale results after async operation
        if (isLoadStale(myLoadId, startMode, loadGeneration)) {
          console.log('[Feed] Discarding stale cache results');
          return;
        }

        if (cachedEvents.length > 0) {
          // Filter cached events the same way we filter fresh events
          const validCached = cachedEvents.filter((event) => {
            if (filterMode === 'following' && isReply(event)) return false;
            if (authorPubkey) {
              if (authorScope === 'top-level' && !isTopLevelForScope(event)) return false;
              if (authorScope === 'replies' && !isReplyForScope(event)) return false;
            }
            return passesFeedFilters(event);
          });

          if (validCached.length > 0) {
            console.log(`[Feed] Cache hit: ${validCached.length} events (instant paint)`);
            // dedupeAndSort handles kind 6 expansion + tracks seenEventIds
            events = dedupeAndSort(validCached);
            lastEventTime = Math.max(...events.map(getEventSortTime));
            loading = false;
            error = false;

            // Fetch fresh data in background
            setTimeout(() => fetchFreshData(), 100);

            // Start real-time subscription
            try {
              startRealtimeSubscription();
            } catch {
              // Non-critical
            }
            return;
          }
        }
      }

      // Check for stale results before proceeding
      if (isLoadStale(myLoadId, startMode, loadGeneration)) {
        console.log('[Feed] Discarding stale results (before relay fetch)');
        return;
      }

      // Re-check before resetting state for the network load, or a
      // superseded load could wipe the newer tab's events/seenEventIds.
      if (isLoadStale(myLoadId, startMode, loadGeneration)) {
        return;
      }

      loading = true;
      error = false;
      events = [];
      forgetSeen();
      paginationFloorTs = null;
      hasMore = true;
      loadingMore = false;

      if (!$ndk) {
        console.error('[Feed] NDK not initialized');
        loading = false;
        error = true;
        return;
      }

      const timeWindow = calculateTimeWindow('initial');

      // Start NDK connection in parallel with Primal fast-path fetch.
      // Primal is HTTP-based and only needs the ndk reference (not a live connection),
      // so we can overlap these to save 200-500ms on cold start.
      const ndkConnectPromise = ensureNdkConnected();

      // Kick off Primal pre-fetch for modes that use it (following, global, polls)
      // These run concurrently with NDK connection — we'll await them in the mode-specific blocks
      let primalPrefetch: Promise<any> | null = null;
      if (filterMode === 'following' && $userPublickey) {
        primalPrefetch = fetchContactListFromPrimal($userPublickey).catch(() => null);
      } else if (filterMode === 'global' && !authorPubkey) {
        primalPrefetch = fetchGlobalFromPrimal($ndk, {
          limit: 200,
          since: sevenDaysAgo()
        }).catch(() => null);
      }

      // For global mode with Primal HTTP pre-fetch, do NOT block first paint on
      // NDK WebSocket handshake — relayPoolPromise will await ndkConnectPromise
      // in parallel while Primal HTTP can render immediately.
      const deferNdkAwaitForGlobalPrimal = filterMode === 'global' && !authorPubkey && !!primalPrefetch;
      if (deferNdkAwaitForGlobalPrimal) {
        ndkConnectPromise.catch((err) => {
          console.warn('[Feed] Background NDK connect error (Primal path active):', err);
        });
      } else {
        // Now await NDK connection (Primal fetch is running in parallel)
        try {
          await ndkConnectPromise;
        } catch (err) {
          console.error('[Feed] Failed to ensure NDK connection:', err);
          // Only the latest load may surface the error state.
          if (!isLoadStale(myLoadId, startMode, loadGeneration)) {
            loading = false;
            error = true;
          }
          return;
        }
      }

      // Check for stale results after waiting for connection
      if (isLoadStale(myLoadId, startMode, loadGeneration)) {
        console.log('[Feed] Discarding stale results (after connection wait)');
        return;
      }

      // Handle different filter modes
      if (filterMode === 'following') {
        // Following mode: only show notes (not replies) from followed users
        if (!$userPublickey) {
          loading = false;
          error = false;
          events = [];
          return;
        }

        // ═══════════════════════════════════════════════════════════════
        // RACE: Primal fast path vs Outbox model (whichever returns first wins)
        // Both start concurrently. The winner's results are shown immediately.
        // The loser's promise is kept alive — when it resolves, any new events
        // are merged in the background (no redundant supplementWithOutbox call).
        // ═══════════════════════════════════════════════════════════════

        // Get followed pubkeys early — outbox module caches these, so this is near-instant
        if (followedPubkeysForRealtime.length === 0) {
          followedPubkeysForRealtime = await getFollowedPubkeys($ndk, $userPublickey);
        }

        // Start Primal fetch (non-blocking)
        const primalPromise = (async (): Promise<NDKEvent[] | null> => {
          try {
            const primalFollows =
              (primalPrefetch ? await primalPrefetch : null) ||
              (await fetchContactListFromPrimal($userPublickey));
            primalPrefetch = null; // Consumed

            if (!primalFollows || primalFollows.length === 0) return null;

            // Update followed pubkeys if Primal has fresher data
            if (primalFollows.length > followedPubkeysForRealtime.length) {
              followedPubkeysForRealtime = primalFollows;
            }

            const { events: primalEvents } = await fetchFeedFromPrimal($ndk, primalFollows, {
              limit: 300,
              since: timeWindow.since,
              includeReplies: false
            });

            return filterFollowingEvents(primalEvents);
          } catch {
            return null;
          }
        })();

        // Start outbox fetch concurrently
        const outboxOptions: any = {
          since: timeWindow.since,
          kinds: [1, 6, 1068],
          limit: foodFilterActive ? 200 : 300,
          timeoutMs: 5000,
          maxRelays: 10
        };

        // Relay-side hashtag filter — kept on the same predicate as the
        // client-side test so the wire query and the local filter cannot
        // disagree about what this view is asking for.
        if (foodFilterActive) {
          outboxOptions.additionalFilter = {
            '#t': FOOD_HASHTAGS
          };
        }

        const outboxPromise = fetchFollowingEvents($ndk, $userPublickey, outboxOptions);

        // Race: use whichever resolves with good data first
        const primalResult = await Promise.race([
          primalPromise,
          outboxPromise.then(
            () => null as NDKEvent[] | null,
            () => null as NDKEvent[] | null
          )
        ]);

        if (primalResult && primalResult.length >= 10) {
          // Primal won — show results immediately
          if (isLoadStale(myLoadId, startMode, loadGeneration)) {
            return;
          }

          events = dedupeAndSort(primalResult);
          loading = false;
          error = false;

          if (events.length > 0) {
            lastEventTime = Math.max(...events.map(getEventSortTime));
            await cacheEvents();
          }

          try {
            startRealtimeSubscription();
          } catch {
            // Non-critical
          }

          // Reuse the already-running outbox promise for background merge
          // (instead of launching a redundant supplementWithOutbox fetch)
          mergeOutboxInBackground(outboxPromise, 'following');

          return;
        }

        // Outbox path: either Primal failed/returned too few, or outbox finished first
        const result: OutboxFetchResult = await outboxPromise;

        if (followedPubkeysForRealtime.length === 0) {
          followedPubkeysForRealtime = await getFollowedPubkeys($ndk, $userPublickey);
        }

        const validEvents = filterFollowingEvents(result.events);

        if (isLoadStale(myLoadId, startMode, loadGeneration)) {
          return;
        }

        events = dedupeAndSort(validEvents);
        loading = false;
        error = false;

        if (events.length > 0) {
          lastEventTime = Math.max(...events.map(getEventSortTime));
          await cacheEvents();
        }

        try {
          startRealtimeSubscription();
        } catch {
          // Non-critical
        }
        return;
      }

      if (filterMode === 'replies') {
        // Notes & Replies mode: show ALL food-related content from followed users
        if (!$userPublickey) {
          loading = false;
          error = false;
          events = [];
          return;
        }

        // ═══════════════════════════════════════════════════════════════
        // RACE: Primal vs Outbox for Replies feed (same pattern as following)
        // ═══════════════════════════════════════════════════════════════

        if (followedPubkeysForRealtime.length === 0) {
          followedPubkeysForRealtime = await getFollowedPubkeys($ndk, $userPublickey);
        }

        // Start Primal fetch (non-blocking) — reuse followedPubkeysForRealtime
        const repliesPrimalPromise = (async (): Promise<NDKEvent[] | null> => {
          try {
            // Use already-cached follow list instead of re-fetching from Primal
            const follows =
              followedPubkeysForRealtime.length > 0
                ? followedPubkeysForRealtime
                : await fetchContactListFromPrimal($userPublickey);

            if (!follows || follows.length === 0) return null;

            if (follows.length > followedPubkeysForRealtime.length) {
              followedPubkeysForRealtime = follows;
            }

            const { events: primalEvents } = await fetchFeedFromPrimal($ndk, follows, {
              limit: 300,
              since: timeWindow.since,
              includeReplies: true
            });

            return filterRepliesEvents(primalEvents);
          } catch {
            return null;
          }
        })();

        // Start outbox fetch concurrently
        const repliesOutboxOptions: any = {
          since: timeWindow.since,
          kinds: [1, 6, 1068],
          limit: foodFilterActive ? 200 : 300,
          timeoutMs: 5000,
          maxRelays: 10
        };

        if (foodFilterActive) {
          repliesOutboxOptions.additionalFilter = {
            '#t': FOOD_HASHTAGS
          };
        }

        const repliesOutboxPromise = fetchFollowingEvents(
          $ndk,
          $userPublickey,
          repliesOutboxOptions
        );

        // Race: use whichever resolves with good data first
        const repliesPrimalResult = await Promise.race([
          repliesPrimalPromise,
          repliesOutboxPromise.then(
            () => null as NDKEvent[] | null,
            () => null as NDKEvent[] | null
          )
        ]);

        if (repliesPrimalResult && repliesPrimalResult.length >= 10) {
          if (isLoadStale(myLoadId, startMode, loadGeneration)) {
            return;
          }

          events = dedupeAndSort(repliesPrimalResult);
          loading = false;
          error = false;

          if (events.length > 0) {
            lastEventTime = Math.max(...events.map(getEventSortTime));
            await cacheEvents();
          }

          prefetchReplyContexts($ndk, events.slice(0, 20)).catch(() => {});

          try {
            startRealtimeSubscription();
          } catch {
            // Non-critical
          }

          // Reuse the already-running outbox promise for background merge
          mergeOutboxInBackground(repliesOutboxPromise, 'replies');

          return;
        }

        // Outbox path
        const result: OutboxFetchResult = await repliesOutboxPromise;

        if (followedPubkeysForRealtime.length === 0) {
          followedPubkeysForRealtime = await getFollowedPubkeys($ndk, $userPublickey);
        }

        const foodEvents = filterRepliesEvents(result.events);

        if (isLoadStale(myLoadId, startMode, loadGeneration)) {
          return;
        }

        events = dedupeAndSort(foodEvents);
        loading = false;
        error = false;

        if (events.length > 0) {
          lastEventTime = Math.max(...events.map(getEventSortTime));
          await cacheEvents();
        }

        prefetchReplyContexts($ndk, events.slice(0, 20)).catch(() => {});

        const authorPubkeys = [...new Set(events.slice(0, 50).map((e) => e.pubkey))];
        prefetchRelayLists(authorPubkeys);

        try {
          startRealtimeSubscription();
        } catch {
          // Non-critical
        }
        return;
      }

      if (filterMode === 'members') {
        // Members feed: show content from private member relays
        if (!$userPublickey) {
          loading = false;
          error = false;
          events = [];
          return;
        }

        // Check if user has active membership
        const membershipStatus = await checkMembershipStatus($userPublickey);
        if (isLoadStale(myLoadId, startMode, loadGeneration)) {
          return;
        }
        if (!membershipStatus.hasActiveMembership) {
          loading = false;
          error = false;
          events = [];
          console.warn('[Feed] User does not have active membership');
          return;
        }

        // Use only members relay (not pro relay) - normalize URL
        const memberRelays: string[] = [normalizeRelayUrl(RELAY_POOLS.members[0])];
        const memberRelayUrl = memberRelays[0];

        // Ensure NDK is connected first
        await ensureNdkConnected();
        console.log('[Feed] Fetching member feed from relay:', memberRelayUrl);

        // Fetch from member relay - show ALL content (not just food-tagged)
        // Members feed should show everything from the members relay
        // NOTE: Members relay is private, so we use temporary relay set
        const memberFilter: any = {
          kinds: [1, 6, 1068],
          since: timeWindow.since,
          limit: 50
        };

        // CRITICAL: Skip NDK cache to prevent events from other relays leaking in
        // Use longer timeout for private relays which may be slower to connect
        // Use temporary relay set since members relay may not be in default pool
        const memberEvents = await fetchFromRelays(
          memberFilter,
          memberRelays,
          PRIVATE_RELAY_TIMEOUT_MS,
          true,
          true
        );

        console.log(`[Feed] Member feed: ${memberEvents.length} events`);

        // Filter events for members feed
        // Note: Members feed shows ALL content from members relay (not just food-related)
        const validMemberEvents = memberEvents.filter((event) => {
          // Exclude replies - only show top-level notes in Members feed
          if (isReply(event)) {
            console.log('[Feed] Members: Filtered out reply event:', event.id);
            return false;
          }

          // Check muted users (the device's local mutes at once; the full
          // NIP-51 list — words, tags, threads, private mutes — once loaded)
          if ($userPublickey) {
            const mutedUsers = getMutedUsers();
            const authorKey = getAuthorKey(event);
            if (authorKey && mutedUsers.includes(authorKey)) {
              console.log('[Feed] Members: Filtered out muted user event:', event.id);
              return false;
            }
            if (isMuted(event)) return false;
          }

          // For members feed, show ALL content (don't apply food filter)
          // The relay filter already ensures we only get members relay content
          return true;
        });

        console.log(
          `[Feed] Members feed: ${validMemberEvents.length} valid events after filtering (from ${memberEvents.length} total)`
        );

        // Check for stale results before applying events
        if (isLoadStale(myLoadId, startMode, loadGeneration)) {
          console.log('[Feed] Discarding stale members results');
          return;
        }

        events = dedupeAndSort(validMemberEvents);
        loading = false;
        error = false;

        if (events.length > 0) {
          lastEventTime = Math.max(...events.map(getEventSortTime));
          await cacheEvents();
        }

        try {
          startRealtimeSubscription();
        } catch {
          // Subscription setup failed - non-critical, events already loaded
        }
        return;
      }

      // ═══════════════════════════════════════════════════════════════
      // GLOBAL MODE: Race Primal against relay pools (not sequential)
      // Both start concurrently. Whichever returns good data first wins.
      // This eliminates the 3-5s delay when Primal times out.
      // ═══════════════════════════════════════════════════════════════

      // Build relay pool filter (always needed as backup, starts immediately)
      // Profile views also ask for kind-1111 comments: the Replies tab
      // shows this author's event-rooted comments interleaved with their
      // kind-1 replies (kinds is OR; the scope filter below does the
      // routing, author-scoped so no sibling-filter trick is needed).
      const hashtagFilter: any = {
        kinds: authorPubkey ? [1, 6, 1068, 1111] : [1, 6, 1068],
        limit: authorPubkey && !foodFilterEnabled ? 100 : 50,
        since: timeWindow.since
      };

      if (!authorPubkey || foodFilterEnabled) {
        hashtagFilter['#t'] = FOOD_HASHTAGS;
      }

      if (authorPubkey) {
        hashtagFilter.authors = [authorPubkey];
      }

      // Start relay pool fetch in parallel with Primal (awaits NDK connect when deferred)
      const relayPoolPromise = (async () => {
        if (deferNdkAwaitForGlobalPrimal) {
          await ndkConnectPromise;
        }
        return fetchFromRelays(hashtagFilter, [
          ...RELAY_POOLS.recipes,
          ...RELAY_POOLS.fallback
        ]);
      })();

      // Start Primal fetch concurrently (only for community global, not profile views)
      let primalGlobalResult: NDKEvent[] | null = null;
      if (!authorPubkey) {
        try {
          // Race: Primal vs relay pools — use whichever finishes with good data first
          const primalPromise = (async (): Promise<NDKEvent[] | null> => {
            try {
              const result = primalPrefetch
                ? await primalPrefetch
                : await fetchGlobalFromPrimal($ndk, {
                    limit: 200,
                    since: sevenDaysAgo()
                  });
              primalPrefetch = null;
              if (!result) return null;
              const { events: primalEvents } = result;

              // Get followed users to exclude from Global feed
              let followedSet = new Set<string>();
              if ($userPublickey) {
                if (followedPubkeysForRealtime.length > 0) {
                  followedSet = new Set(followedPubkeysForRealtime);
                } else {
                  try {
                    const follows = await fetchContactListFromPrimal($userPublickey);
                    followedSet = new Set(follows);
                    followedPubkeysForRealtime = follows;
                  } catch {
                    const follows = await getFollowedPubkeys($ndk, $userPublickey);
                    followedSet = new Set(follows);
                    followedPubkeysForRealtime = follows;
                  }
                }
              }

              const foodEvents = primalEvents.filter((event: NDKEvent) => {
                if ($userPublickey) {
                  const mutedUsers = getMutedUsers();
                  const authorKey = getAuthorKey(event);
                  if (authorKey && mutedUsers.includes(authorKey)) return false;
                  if (isMuted(event)) return false;
                }
                if (isReply(event)) return false;
                if (!passesFeedFilters(event)) return false;
                if (followedSet.size > 0) {
                  const authorKey = getAuthorKey(event);
                  if (authorKey && followedSet.has(authorKey)) return false;
                }
                return true;
              });

              return foodEvents.length >= 15 ? foodEvents : null;
            } catch {
              return null;
            }
          })();

          // Race: if Primal returns good data before relay pools, use it
          primalGlobalResult = await Promise.race([
            primalPromise,
            relayPoolPromise.then(() => null as NDKEvent[] | null)
          ]);

          if (primalGlobalResult && primalGlobalResult.length >= 15) {
            if (isLoadStale(myLoadId, startMode, loadGeneration)) {
              return;
            }

            events = dedupeAndSort(primalGlobalResult);
            loading = false;
            error = false;

            if (events.length > 0) {
              lastEventTime = Math.max(...events.map(getEventSortTime));
              await cacheEvents();
            }

            try {
              startRealtimeSubscription();
            } catch {
              // Non-critical
            }

            return;
          }
        } catch {
          primalPrefetch = null;
        }
      }

      // Relay pools path (either Primal failed/insufficient, or this is a profile view)
      // relayPoolPromise is already running — just await it
      const hashtagEvents = await relayPoolPromise;

      const allFetchedEvents: NDKEvent[] = [...hashtagEvents];

      // Run content-word scanning if hashtag results are insufficient OR stale.
      // Many food posts don't use hashtags, so hashtag-only results can have a
      // freshness gap (e.g., newest is 3+ hours old while unhashtagged food posts
      // exist from minutes ago).
      if (!authorPubkey) {
        const newestHashtagTime =
          hashtagEvents.length > 0 ? Math.max(...hashtagEvents.map((e) => e.created_at || 0)) : 0;
        const THIRTY_MINUTES = 30 * 60;
        const now = Math.floor(Date.now() / 1000);
        const resultsAreStale = newestHashtagTime > 0 && now - newestHashtagTime > THIRTY_MINUTES;

        if (hashtagEvents.length < 30 || resultsAreStale) {
          try {
            const contentEvents = await fetchNotesWithoutHashtags(timeWindow.since);
            allFetchedEvents.push(...contentEvents);
          } catch {
            // Non-critical supplementary fetch
          }
        }
      }

      // Get followed users to exclude from Global feed (if logged in)
      let followedSet = new Set<string>();
      if ($userPublickey && !authorPubkey) {
        // Use the outbox module's function for consistent follow list
        if (followedPubkeysForRealtime.length > 0) {
          followedSet = new Set(followedPubkeysForRealtime);
        } else {
          const followed = await getFollowedPubkeys($ndk, $userPublickey);
          followedSet = new Set(followed);
          followedPubkeysForRealtime = followed; // Cache for real-time subscription
        }
      }

      // Filter, dedupe, and sort - exclude followed users from Global feed
      const validEvents = allFetchedEvents.filter((event) => {
        // Check muted users first (local mutes at once, the NIP-51 list once loaded)
        if ($userPublickey) {
          const mutedUsers = getMutedUsers();
          const authorKey = getAuthorKey(event);
          if (authorKey && mutedUsers.includes(authorKey)) return false;
          if (isMuted(event)) return false;
        }

        // Global feed: exclude replies (only show top-level notes)
        if (!authorPubkey && isReply(event)) {
          return false;
        }

        // Profile view: honor the requested reply scope. NIP-22
        // event-rooted comments count as replies (isReplyForScope), so a
        // Ditto-style comment in a mixed thread lands in Replies — and no
        // kind-1111 comment ever lands in Posts (isTopLevelForScope), where
        // its missing lowercase `e` would otherwise pass it off as a
        // top-level note. External (`I`) and unscoped comments match neither.
        if (authorPubkey) {
          if (authorScope === 'top-level' && !isTopLevelForScope(event)) return false;
          if (authorScope === 'replies' && !isReplyForScope(event)) return false;
        }

        // Mutes always; food test where it is active for this view
        if (!passesFeedFilters(event)) return false;

        if (!authorPubkey) {
          // Also exclude posts from followed users
          if (followedSet.size > 0) {
            const authorKey = getAuthorKey(event);
            if (authorKey && followedSet.has(authorKey)) {
              return false; // Exclude - this belongs in Following/Notes & Replies
            }
          }
        }

        return true;
      });

      // Check for stale results before applying events
      if (isLoadStale(myLoadId, startMode, loadGeneration)) {
        console.log('[Feed] Discarding stale global results');
        return;
      }

      events = dedupeAndSort(validEvents);

      // Always set loading to false, even if no events
      loading = false;
      error = false;

      // Author view finished empty: probe for longform so the empty
      // state can point at the Reads tab instead of "never posted".
      // Posts (top-level) scope only: for the Replies feed the question
      // "do they publish longform?" is irrelevant; an author with
      // articles but no replies must keep the plain empty state, not a
      // "No standard posts found" mislabel. (Skipped, not returned:
      // cache-write and the realtime subscription below still run.)
      if (authorPubkey && authorScope === 'top-level') {
        if (events.length === 0) probeAuthorLongform(authorPubkey);
        else authorHasLongform = false;
      }

      if (events.length > 0) {
        lastEventTime = Math.max(...events.map(getEventSortTime));
        try {
          await cacheEvents();
        } catch {
          // Cache write failed - non-critical
        }
      }

      // Start real-time subscription
      try {
        startRealtimeSubscription();
      } catch {
        // Subscription setup failed - non-critical, events already loaded
      }
    } catch (err) {
      // Always log, even for superseded loads — but only the latest load may
      // write loading/error/events (its failure must not clobber the newer
      // load's UI state).
      console.error(`[Feed] Load #${myLoadId} (${startMode}) failed:`, err);
      if (myLoadId === currentLoadId) {
        loading = false;
        error = true;
        events = [];
      }
    } finally {
      // Ownership-aware cleanup: a superseded load must not clear the flag
      // the newer load set, or the guard would let a third call run
      // concurrently with the second.
      if (myLoadId === currentLoadId) {
        loadInProgress = false;
        loadingMode = null;
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // REAL-TIME SUBSCRIPTION
  // ═══════════════════════════════════════════════════════════════

  let realtimeStarted = false;

  async function startRealtimeSubscription() {
    // On the very first call, defer to avoid competing with feed load for relay bandwidth
    if (!realtimeStarted) {
      realtimeStarted = true;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    // Clean up any existing subscriptions
    stopSubscriptions();

    // The view can have changed during the wait above.
    if (isAnyoneFeed()) return;

    const timeWindow = calculateTimeWindow('realtime');
    const since = timeWindow.since;

    // Handle different filter modes for real-time subscriptions
    if (filterMode === 'following' || filterMode === 'replies') {
      if (!$userPublickey) return;

      if (followedPubkeysForRealtime.length === 0) {
        followedPubkeysForRealtime = await getFollowedPubkeys($ndk, $userPublickey);
      }

      if (followedPubkeysForRealtime.length === 0) return;

      // Single subscription — NDK handles splitting large author lists into
      // relay-appropriate REQs internally. This replaces N/100 open subs.
      const sub = $ndk.subscribe(
        {
          kinds: [1, 6, 1068 as number] as number[],
          authors: followedPubkeysForRealtime,
          since
        },
        { closeOnEose: false }
      );

      sub.on('event', (event: NDKEvent) => {
        if (filterMode === 'following' && isReply(event)) return;
        if (!passesFeedFilters(event)) return;
        handleRealtimeEvent(event);
      });

      activeSubscriptions.push(sub);
      return;
    }

    if (filterMode === 'members') {
      if (!$userPublickey) return;

      // Check membership status for real-time subscription
      const membershipStatus = await checkMembershipStatus($userPublickey);
      if (!membershipStatus.hasActiveMembership) return;

      // Use only members relay (not pro relay) - normalize URL
      const memberRelays: string[] = [normalizeRelayUrl(RELAY_POOLS.members[0])];

      // Subscribe to member relay - show ALL content (not just food-tagged)
      const memberFilter: any = {
        kinds: [1, 6, 1068],
        since
      };

      // Create subscription to member relays using NDKRelaySet
      // IMPORTANT: Skip NDK cache entirely to prevent events from other relays leaking in
      // NOTE: Members relay requires temporary connection since it's a private relay
      try {
        const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
        const relaySet = NDKRelaySet.fromRelayUrls(memberRelays, $ndk, true);

        const sub = $ndk.subscribe(
          memberFilter,
          {
            closeOnEose: false,
            cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
          },
          relaySet
        );

        sub.on('event', (event: NDKEvent) => {
          // Exclude replies
          if (isReply(event)) return;

          // For members feed, show ALL content (no food filter)
          handleRealtimeEvent(event);
        });

        activeSubscriptions.push(sub);
      } catch (err) {
        console.warn(`[Feed] Failed to subscribe to member relays:`, err);
      }

      return;
    }

    // Global mode / Profile view - default subscription
    // Single subscription for content (food-filtered or all posts based on context)
    const hashtagFilter: any = {
      kinds: authorPubkey ? [1, 6, 1068, 1111] : [1, 6, 1068],
      since
    };

    // Only add food hashtag filter when needed
    // For profile view: respect the toggle
    // For global feed: always filter for food content
    if (!authorPubkey || foodFilterEnabled) {
      hashtagFilter['#t'] = FOOD_HASHTAGS;
    }

    if (authorPubkey) {
      hashtagFilter.authors = [authorPubkey];
    }

    // Subscribe without relay targeting for now (NDK will use connected relays)
    const hashtagSub = $ndk.subscribe(hashtagFilter, {
      closeOnEose: false
    });
    hashtagSub.on('event', (event: NDKEvent) => {
      // Global feed: exclude replies (only show top-level notes)
      if (!authorPubkey && isReply(event)) {
        return;
      }

      // Profile view: respect authorScope (matches initial load filter)
      if (authorPubkey) {
        if (authorScope === 'top-level' && !isTopLevelForScope(event)) return;
        if (authorScope === 'replies' && !isReplyForScope(event)) return;
      }

      // For Global feed, exclude posts from followed users
      if (!authorPubkey && followedPubkeysForRealtime.length > 0) {
        const authorKey = getAuthorKey(event);
        if (authorKey && followedPubkeysForRealtime.includes(authorKey)) {
          return; // Skip - belongs in Following/Notes & Replies
        }
      }

      // Mutes always; food test where it is active for this view
      if (!passesFeedFilters(event)) {
        return;
      }
      handleRealtimeEvent(event);
    });

    activeSubscriptions.push(hashtagSub);

    // For Global mode: start periodic content-scan to catch food posts without hashtags.
    // The realtime subscription only sees hashtagged posts; this fills the gap.
    if (!authorPubkey && filterMode === 'global') {
      startPeriodicContentRefresh();
    }
  }

  // ─── Periodic content refresh for Global feed ───────────────
  let contentRefreshTimer: ReturnType<typeof setInterval> | null = null;
  const CONTENT_REFRESH_INTERVAL_MS = 60_000; // every 60s
  let contentRefreshVisibilityHandler: (() => void) | null = null;

  function startPeriodicContentRefresh() {
    stopPeriodicContentRefresh();
    contentRefreshTimer = setInterval(runContentRefresh, CONTENT_REFRESH_INTERVAL_MS);
    // Catch up once when the tab becomes visible again instead of letting
    // the 60s tick spin while hidden — each tick is a multi-relay discovery
    // fetch nobody is looking at.
    contentRefreshVisibilityHandler = () => {
      if (!document.hidden) runContentRefresh();
    };
    document.addEventListener('visibilitychange', contentRefreshVisibilityHandler);
  }

  function stopPeriodicContentRefresh() {
    if (contentRefreshTimer) {
      clearInterval(contentRefreshTimer);
      contentRefreshTimer = null;
    }
    if (contentRefreshVisibilityHandler) {
      document.removeEventListener('visibilitychange', contentRefreshVisibilityHandler);
      contentRefreshVisibilityHandler = null;
    }
  }

  async function runContentRefresh() {
    if (isDestroyed || filterMode !== 'global' || isAnyoneFeed() || !$ndk) return;
    // Skip ticks while the tab is hidden; the visibilitychange handler
    // above runs one refresh when the user comes back, and `since` is
    // anchored on lastEventTime so that single fetch covers the gap.
    if (typeof document !== 'undefined' && document.hidden) return;

    try {
      // Targeted #t-filtered since-windowed fetch instead of pulling 300 unfiltered
      // global notes every 60s across temporary discovery relays.
      const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
      const since = Math.max(tenMinutesAgo, lastEventTime + 1);
      const contentEvents = await fetchFromRelays(
        {
          kinds: [1, 6, 1068],
          '#t': FOOD_HASHTAGS,
          since,
          limit: 60
        },
        RELAY_POOLS.recipes
      );

      if (isDestroyed || filterMode !== 'global') return;

      // Get followed users to exclude from Global feed
      const followedSet = new Set(followedPubkeysForRealtime);

      const allowed = contentEvents.filter((e) => {
        if (isReply(e)) return false;
        if (!passesFeedFilters(e)) return false;
        if (followedSet.size > 0) {
          const authorKey = getAuthorKey(e);
          if (authorKey && followedSet.has(authorKey)) return false;
        }
        return true;
      });

      // Open reposts first: the feed lists a repost under its note's id, so
      // that is the id to check.
      const newEvents: NDKEvent[] = [];
      for (const raw of allowed) {
        const event = expandRepostEvent(raw);
        if (event?.id && isFirstCopy(event)) newEvents.push(event);
      }

      if (newEvents.length > 0) {
        if (isScrolledToTop) {
          events = dedupeAndSort([...newEvents, ...events]);
        } else {
          pendingNewEvents = [...pendingNewEvents, ...newEvents];
          showNewPostsButton = true;
        }

        const maxTime = Math.max(...newEvents.map(getEventSortTime));
        if (maxTime > lastEventTime) lastEventTime = maxTime;

        await cacheEvents();
      }
    } catch {
      // Non-critical background refresh
    }
  }

  function handleRealtimeEvent(event: NDKEvent) {
    // Skip if already seen. The subscriptions apply the view's filters first.
    if (seenEventIds.has(event.id)) {
      if (event.kind !== 6) keepCopy(event);
      return;
    }

    // Mutes always; food test where it is active for this view (Global always,
    // Members never, Following/Replies/profile per the member's choice).
    if (!passesFeedFilters(event)) return;

    // Expand NIP-18 kind 6 reposts into their underlying note (with metadata)
    // so the rendering pipeline (which expects kind 1/1068) works correctly.
    let queued = event;
    if (event.kind === 6) {
      // Mark the kind:6 wrapper as seen FIRST — even if expansion fails for a
      // malformed/unsupported repost, we don't want to re-attempt expansion
      // every time the relay redelivers it.
      seenEventIds.add(event.id);
      const expanded = expandRepostEvent(event);
      if (!expanded || !expanded.id) return;
      // Skip if the underlying note is already in the feed
      if (seenEventIds.has(expanded.id)) {
        keepCopy(expanded);
        return;
      }
      queued = expanded;
    }

    // Mark as seen and queue for batch processing
    seenEventIds.add(queued.id);
    pendingEvents.push(queued);

    debouncedBatchProcess();
  }

  function debouncedBatchProcess() {
    if (batchTimeout) clearTimeout(batchTimeout);
    batchTimeout = setTimeout(processBatch, BATCH_DEBOUNCE_MS);
  }

  // RAF throttling flag for smooth UI updates
  let rafScheduled = false;

  async function processBatch() {
    if (pendingEvents.length === 0) return;

    const batch = [...pendingEvents];
    pendingEvents = [];

    // Throttle UI updates using requestAnimationFrame for smoother performance
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(() => {
        // Same gate as fetchFreshAndMerge / runContentRefresh: only mutate the
        // rendered list while the user is at the top. Prepending mid-scroll
        // shifts content under the user's finger on iOS Safari (no scroll
        // anchoring support) — divert to the "N new posts" pill instead.
        if (isScrolledToTop) {
          // A background refresh can have added one of these while it waited
          // here. The same id twice in `events` stops the whole feed, so the
          // copy already on screen stays and the other is dropped.
          events = dedupeAndSort([...events, ...batch]);
        } else {
          // An older repost goes in at its date when that is below the screen.
          // Higher up it would move the page, so it waits, without the pill,
          // until the reader is back at the top.
          const waiting = placeBelowScreen(batch);
          pendingNewEvents = [...pendingNewEvents, ...waiting];
          if (waiting.some((e) => !isOlderRepost(e))) showNewPostsButton = true;
        }

        // Update last event time
        const maxTime = Math.max(...batch.map(getEventSortTime));
        if (maxTime > lastEventTime) lastEventTime = maxTime;

        rafScheduled = false;

        // Cache in background (don't block UI)
        cacheEvents().catch(() => {
          // Cache write failed - non-critical
        });
      });
    } else {
      // If RAF already scheduled, re-queue events for next batch
      pendingEvents.push(...batch);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // BACKGROUND REFRESH
  // ═══════════════════════════════════════════════════════════════

  // ─── Shared event filters for Following / Replies ────────────

  /** Filter events for Following mode (top-level notes only, mute + food checks) */
  function filterFollowingEvents(rawEvents: NDKEvent[]): NDKEvent[] {
    return rawEvents.filter((event) => {
      if (isReply(event)) return false;
      if ($userPublickey) {
        const mutedUsers = getMutedUsers();
        const authorKey = getAuthorKey(event);
        if (authorKey && mutedUsers.includes(authorKey)) return false;
      }
      return passesFeedFilters(event);
    });
  }

  /** Filter events for Replies mode (notes + replies, mute + food checks) */
  function filterRepliesEvents(rawEvents: NDKEvent[]): NDKEvent[] {
    return rawEvents.filter((event) => {
      if ($userPublickey) {
        const mutedUsers = getMutedUsers();
        const authorKey = getAuthorKey(event);
        if (authorKey && mutedUsers.includes(authorKey)) return false;
      }
      return passesFeedFilters(event);
    });
  }

  /**
   * Reuse an already-running outbox promise to merge its results in the background.
   * Replaces the old supplementWithOutbox() which launched a *new* outbox fetch,
   * effectively tripling network work when Primal won the race.
   */
  function mergeOutboxInBackground(
    outboxPromise: Promise<OutboxFetchResult>,
    mode: 'following' | 'replies'
  ) {
    // Capture state at schedule time so we can detect stale results
    const scheduledGeneration = getCurrentRelayGeneration();
    const scheduledMode = filterMode;

    // Small delay to let the initial render settle
    setTimeout(async () => {
      try {
        // Don't merge if component was destroyed or user switched tabs/relays
        if (isDestroyed) return;
        if (filterMode !== scheduledMode) return;
        if (isStaleResult(scheduledGeneration)) return;

        const result = await outboxPromise;

        // Re-check after await — mode or generation could have changed
        if (isDestroyed || filterMode !== scheduledMode) return;

        const filterFn = mode === 'following' ? filterFollowingEvents : filterRepliesEvents;
        const filtered = filterFn(result.events);

        const newEvents = filtered.filter(isFirstCopy);

        if (newEvents.length > 0) {
          events = dedupeAndSort([...events, ...newEvents]);

          const maxTime = Math.max(...newEvents.map(getEventSortTime));
          if (maxTime > lastEventTime) {
            lastEventTime = maxTime;
          }

          await cacheEvents();
        }
      } catch {
        // Background merge is non-critical
      }
    }, 300);
  }

  // ═══════════════════════════════════════════════════════════════
  // BACKGROUND FETCH AND MERGE (Stale-While-Revalidate)
  // ═══════════════════════════════════════════════════════════════

  /**
   * Fetch fresh content from Primal in background and merge with displayed events
   * Called after instant cache paint to get latest content.
   * Returns 'ok' when fresh data was merged, 'switched' when the user
   * changed tabs mid-refresh (caller must not react), or 'failed' when
   * the refresh threw — callers use that to fall back to a full load.
   */
  async function fetchFreshAndMerge(): Promise<'ok' | 'switched' | 'failed'> {
    // Don't run for members (private relay not in Primal)
    if (filterMode === 'members' || isAnyoneFeed()) {
      return 'switched';
    }

    // Capture current mode to detect stale results after async operations
    const startMode = filterMode;

    try {
      const startTime = performance.now();
      let freshEvents: NDKEvent[] = [];

      if (startMode === 'following' || startMode === 'replies') {
        if (!$userPublickey) return 'switched';

        // Reuse cached follow list — avoid redundant Primal call
        const follows =
          followedPubkeysForRealtime.length > 0
            ? followedPubkeysForRealtime
            : await fetchContactListFromPrimal($userPublickey);

        if (filterMode !== startMode) return 'switched';
        if (follows.length === 0) return 'switched';

        followedPubkeysForRealtime = follows;

        const { events: primalEvents } = await fetchFeedFromPrimal($ndk, follows, {
          limit: 100,
          since: sevenDaysAgo(),
          includeReplies: startMode === 'replies'
        });

        if (filterMode !== startMode) return 'switched';

        const filterFn = startMode === 'following' ? filterFollowingEvents : filterRepliesEvents;
        freshEvents = filterFn(primalEvents);
      } else if (startMode === 'global') {
        // Get followed users to exclude (if logged in)
        let followedSet = new Set<string>();
        if ($userPublickey) {
          // Reuse cached follow list
          if (followedPubkeysForRealtime.length > 0) {
            followedSet = new Set(followedPubkeysForRealtime);
          } else {
            try {
              const follows = await fetchContactListFromPrimal($userPublickey);
              followedSet = new Set(follows);
              followedPubkeysForRealtime = follows;
            } catch {
              const follows = await getFollowedPubkeys($ndk, $userPublickey);
              followedSet = new Set(follows);
              followedPubkeysForRealtime = follows;
            }
          }
        }

        // Check if user switched tabs
        if (filterMode !== startMode) return 'switched';

        const { events: primalEvents } = await fetchGlobalFromPrimal($ndk, {
          limit: 200,
          since: sevenDaysAgo()
        });

        // Check again after async fetch
        if (filterMode !== startMode) return 'switched';

        // Apply food filter and exclude followed users
        freshEvents = primalEvents.filter((event) => {
          // Check muted users
          if ($userPublickey) {
            const mutedUsers = getMutedUsers();
            const authorKey = getAuthorKey(event);
            if (authorKey && mutedUsers.includes(authorKey)) return false;
          }

          // Exclude replies
          if (isReply(event)) return false;

          // Mutes always; food test where it is active for this view
          if (!passesFeedFilters(event)) return false;

          // Exclude posts from followed users (they go in Following feed)
          if (followedSet.size > 0) {
            const authorKey = getAuthorKey(event);
            if (authorKey && followedSet.has(authorKey)) return false;
          }

          return true;
        });
      }

      // Final stale check before applying results
      if (filterMode !== startMode) return 'switched';

      console.log(
        `[Feed] Background refresh: ${freshEvents.length} events in ${(performance.now() - startTime).toFixed(0)}ms`
      );

      // Find events we don't already have
      const existingIds = new Set(events.map((e) => e.id));
      const newEvents = freshEvents.filter((e) => !existingIds.has(e.id));

      if (newEvents.length > 0) {
        console.log(`[Feed] ${newEvents.length} new posts found`);

        // Add to seen set
        for (const e of newEvents) {
          seenEventIds.add(e.id);
        }

        if (isScrolledToTop) {
          // User is at top - auto-prepend smoothly
          events = dedupeAndSort([...newEvents, ...events]);
        } else {
          // User is scrolled down - show "new posts" button. Append (don't
          // replace): realtime processBatch also diverts events here, and a
          // replacement would silently drop them (they're already marked
          // seen, so they would never render). loadPendingPosts dedupes the
          // combined list by id.
          pendingNewEvents = [...pendingNewEvents, ...newEvents];
          showNewPostsButton = true;
        }

        // Update last event time
        const maxTime = Math.max(...newEvents.map(getEventSortTime));
        if (maxTime > lastEventTime) {
          lastEventTime = maxTime;
        }
      }

      // Update cache for next session (merge fresh + existing)
      const allEvents = dedupeAndSort([...freshEvents, ...events]);
      saveToInstantCache(startMode, allEvents);
      await cacheEvents();

      // Start realtime subscription if not already running
      try {
        startRealtimeSubscription();
      } catch {
        // Non-critical
      }

      return 'ok';
    } catch (err) {
      // Only log if it's not a tab-switch scenario. Error objects
      // JSON.stringify to {} — log the message so the failure is
      // actually diagnosable from the console.
      if (filterMode === startMode) {
        console.warn(
          '[Feed] Background fetch failed:',
          err instanceof Error ? err.message : String(err)
        );
      }
      return 'failed';
    }
  }

  /**
   * Load pending new posts into the feed
   */
  function loadPendingPosts() {
    if (pendingNewEvents.length === 0) return;

    events = dedupeAndSort([...pendingNewEvents, ...events]);
    pendingNewEvents = [];
    showNewPostsButton = false;

    // Scroll to top smoothly
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  /**
   * Handle scroll position tracking for "new posts" button behavior
   * Throttled to prevent performance issues
   */
  let scrollThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  // The element the 'scroll' listener is attached to (the app scroller, or
  // the window as a fallback), kept so it is removed from the same target.
  let scrollTarget: EventTarget | null = null;
  function handleFeedScroll() {
    if (typeof window === 'undefined') return;

    // Throttle scroll handling to max once per 100ms
    if (scrollThrottleTimer) return;
    scrollThrottleTimer = setTimeout(() => {
      scrollThrottleTimer = null;
    }, 100);

    // The feed scrolls inside #app-scroll, not the window (the window's scroll offset
    // stayed 0 and this listener never fired, so "at top" was always true).
    const scrollTop = feedScrollTop(scrollTarget instanceof HTMLElement ? scrollTarget : null);
    const wasAtTop = isScrolledToTop;
    isScrolledToTop = isAtTop(scrollTop);

    // If user scrolled to top and there are pending posts, auto-load them
    if (isScrolledToTop && !wasAtTop && pendingNewEvents.length > 0) {
      loadPendingPosts();
    }
  }

  async function fetchFreshData() {
    try {
      // Only refresh for global mode (Following/Replies use real-time subscriptions)
      if (filterMode !== 'global' || isAnyoneFeed()) return;

      const timeWindow = calculateTimeWindow('initial');
      const filter: any = {
        kinds: authorPubkey ? [1, 6, 1068, 1111] : [1, 6, 1068],
        limit: authorPubkey && !foodFilterEnabled ? 100 : 50,
        since: timeWindow.since
      };

      // Only add food hashtag filter when needed
      // For profile view: respect the toggle
      // For global feed: always filter for food content
      if (!authorPubkey || foodFilterEnabled) {
        filter['#t'] = FOOD_HASHTAGS;
      }

      if (authorPubkey) {
        filter.authors = [authorPubkey];
      }

      const freshEvents = await fetchFromRelays(filter, [
        ...RELAY_POOLS.recipes,
        ...RELAY_POOLS.fallback
      ]);

      // Expand kind:6 wrappers into their inner kind:1/1068 notes BEFORE the
      // food/mute/reply filter runs. Without this, kind:6 wrappers (JSON
      // blobs / non-food tags) leak into the rendered events array.
      // Mark each wrapper id as seen so we don't reprocess it elsewhere.
      const expandedFreshEvents: NDKEvent[] = [];
      for (const raw of freshEvents) {
        if (raw.kind === 6) {
          seenEventIds.add(raw.id);
          const inner = expandRepostEvent(raw);
          if (inner && inner.id) expandedFreshEvents.push(inner);
        } else {
          expandedFreshEvents.push(raw);
        }
      }

      // For Global feed, exclude posts from followed users
      const followedSet = new Set(followedPubkeysForRealtime);

      const validNew = expandedFreshEvents.filter((e) => {
        // Global feed: exclude replies
        if (!authorPubkey && isReply(e)) {
          return false;
        }

        // Profile view: honor the requested reply scope (matches the
        // initial load filter; NIP-22 event-rooted comments count as
        // replies).
        if (authorPubkey) {
          if (authorScope === 'top-level' && !isTopLevelForScope(e)) return false;
          if (authorScope === 'replies' && !isReplyForScope(e)) return false;
        }

        // Check muted users
        if ($userPublickey) {
          const mutedUsers = getMutedUsers();
          const authorKey = getAuthorKey(e);
          if (authorKey && mutedUsers.includes(authorKey)) return false;
        }

        // Mutes always; food test where it is active for this view
        if (!passesFeedFilters(e)) return false;

        // Exclude followed users from Global feed
        if (followedSet.size > 0) {
          const authorKey = getAuthorKey(e);
          if (authorKey && followedSet.has(authorKey)) {
            return false;
          }
        }

        return isFirstCopy(e);
      });

      if (validNew.length > 0) {
        events = [...validNew, ...events].sort((a, b) => getEventSortTime(b) - getEventSortTime(a));
        lastEventTime = Math.max(lastEventTime, ...validNew.map(getEventSortTime));
        await cacheEvents();
      }
    } catch {
      // Background refresh failed - non-critical
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // LOAD MORE (PAGINATION)
  // ═══════════════════════════════════════════════════════════════

  async function loadMore() {
    if (isAnyoneFeed()) {
      hasMore = false;
      return;
    }

    // `loading` too: the cooldown-retry timer in the intersection
    // callback fires on a delay and must not run against a feed that a
    // tab switch or reload has begun resetting (empty events, fresh
    // hasMore) — a page fetched there could strand the new feed's
    // pagination.
    if (loading || loadingMore || !hasMore || Date.now() < loadMoreCooldownUntil) return;

    try {
      loadingMore = true;

      const oldestEvent = events[events.length - 1];
      if (!oldestEvent?.created_at) {
        hasMore = false;
        return;
      }

      // Use adaptive timeboxing for pagination
      const paginationWindow = calculateTimeWindow('pagination');
      let olderEvents: NDKEvent[] = [];

      // Handle different filter modes
      if (filterMode === 'following' || filterMode === 'replies') {
        if (!$userPublickey) {
          hasMore = false;
          return;
        }

        // Build options for outbox model - conditionally include food filter
        const loadMoreOptions: any = {
          since: paginationWindow.since,
          until: paginationWindow.until,
          kinds: [1, 6, 1068],
          limit: foodFilterActive ? 100 : 150, // Fetch more when showing all posts
          timeoutMs: 5000,
          maxRelays: 10
        };

        // Only add food hashtag filter when food filter is enabled
        if (foodFilterActive) {
          loadMoreOptions.additionalFilter = {
            '#t': FOOD_HASHTAGS // Server-side food filtering!
          };
        }

        const result = await fetchFollowingEvents($ndk, $userPublickey, loadMoreOptions);

        olderEvents = result.events;
      } else if (filterMode === 'members') {
        if (!$userPublickey) {
          hasMore = false;
          return;
        }

        // Check membership status
        const membershipStatus = await checkMembershipStatus($userPublickey);
        if (!membershipStatus.hasActiveMembership) {
          hasMore = false;
          return;
        }

        // Use only members relay (not pro relay) - normalize URL for consistency
        const memberRelays: string[] = [normalizeRelayUrl(RELAY_POOLS.members[0])]; // Only pantry.zap.cooking

        // Fetch older events from member relay (all content, not just food-tagged)
        const memberFilter: any = {
          kinds: [1, 6, 1068],
          since: paginationWindow.since,
          until: paginationWindow.until,
          limit: 100 // Increased from 20 for deeper pagination
        };

        // CRITICAL: Skip NDK cache to prevent events from other relays leaking in
        // Use longer timeout for private relays
        // Use temporary relay set since members relay may not be in default pool
        olderEvents = await fetchFromRelays(
          memberFilter,
          memberRelays,
          PRIVATE_RELAY_TIMEOUT_MS,
          true,
          true
        );
      } else {
        // Global mode / Profile view - use hashtag filter with timeboxing
        // Profile views also page in kind-1111 comments for the Replies tab.
        const filter: any = {
          kinds: authorPubkey ? [1, 6, 1068, 1111] : [1, 6, 1068],
          since: paginationWindow.since,
          until: paginationWindow.until,
          limit: authorPubkey && !foodFilterEnabled ? 150 : 100 // Fetch more for profile view when showing all posts
        };

        // Only add food hashtag filter when needed
        // For profile view: respect the toggle
        // For global feed: always filter for food content
        if (!authorPubkey || foodFilterEnabled) {
          filter['#t'] = FOOD_HASHTAGS;
        }

        if (authorPubkey) {
          filter.authors = [authorPubkey];
        }

        olderEvents = await fetchFromRelays(filter, [
          ...RELAY_POOLS.recipes,
          ...RELAY_POOLS.fallback
        ]);
      }

      // Advance the pagination floor past everything this page actually
      // returned inside the window we asked for, duplicates included, so an
      // all-duplicate page can never cause the same window to be
      // re-requested. Events outside [since, until] come from relays that
      // ignore the filter and must not steer the floor: older junk would
      // drag it past history we haven't fetched (skipping it and tripping
      // the 30-day guard early); newer junk says nothing about this window.
      // A page with events but none in-window means the window is
      // exhausted, so the floor moves to its `since` edge.
      if (olderEvents.length > 0) {
        const { since: windowSince, until: windowUntil } = paginationWindow;
        let oldestInWindow = Infinity;
        for (const e of olderEvents) {
          const ts = e.created_at ?? getEventSortTime(e);
          if (!ts || ts < windowSince) continue;
          if (windowUntil !== undefined && ts > windowUntil) continue;
          if (ts < oldestInWindow) oldestInWindow = ts;
        }
        const pageFloor = oldestInWindow === Infinity ? windowSince : oldestInWindow;
        paginationFloorTs =
          paginationFloorTs === null ? pageFloor : Math.min(paginationFloorTs, pageFloor);
      }

      // Expand kind:6 wrappers into their inner kind:1/1068 notes before
      // the per-mode filter runs. Same reason as fetchFreshData: without
      // this, kind:6 wrappers leak into `events` and break rendering/dedup.
      const expandedOlderEvents: NDKEvent[] = [];
      for (const raw of olderEvents) {
        if (raw.kind === 6) {
          // Mark the wrapper seen even when expansion fails — a malformed
          // repost must not be re-expanded on every page (same policy as
          // the realtime handler).
          seenEventIds.add(raw.id);
          const inner = expandRepostEvent(raw);
          if (inner && inner.id) expandedOlderEvents.push(inner);
        } else if (raw.id) {
          expandedOlderEvents.push(raw);
        }
      }

      // For Global feed, exclude posts from followed users
      const followedSet = new Set(followedPubkeysForRealtime);

      const validOlder = expandedOlderEvents.filter((e) => {
        // Check muted users
        if ($userPublickey) {
          const mutedUsers = getMutedUsers();
          const authorKey = getAuthorKey(e);
          if (authorKey && mutedUsers.includes(authorKey)) return false;
        }

        // Filter replies based on mode
        if (filterMode === 'following' && isReply(e)) {
          return false; // Following mode: exclude replies
        }

        if (filterMode === 'members' && isReply(e)) {
          return false; // Members mode: exclude replies
        }

        if (!authorPubkey && filterMode === 'global' && isReply(e)) {
          return false; // Global mode: exclude replies
        }

        // Profile view: honor the requested reply scope (matches the
        // initial load filter; NIP-22 event-rooted comments count as
        // replies).
        if (authorPubkey) {
          if (authorScope === 'top-level' && !isTopLevelForScope(e)) return false;
          if (authorScope === 'replies' && !isReplyForScope(e)) return false;
        }

        // Mutes always; food test where it is active for this view
        if (!passesFeedFilters(e)) return false;

        // Exclude followed users from Global feed
        if (!authorPubkey && filterMode === 'global' && followedSet.size > 0) {
          const authorKey = getAuthorKey(e);
          if (authorKey && followedSet.has(authorKey)) {
            return false;
          }
        }

        return isFirstCopy(e);
      });

      if (validOlder.length > 0) {
        // Pre-seed the first few new items so they render immediately (no skeleton flash)
        for (const e of validOlder.slice(0, 10)) {
          renderedNotes.add(e.id);
        }
        renderedNotes = renderedNotes;
        events = [...events, ...validOlder];
        // Continue fetching if we got events and we're still within time window
        // Check if we've reached the time limit (30 days back). Use the sort
        // time so reposts of older notes don't trigger an early stop.
        const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
        const now = Math.floor(Date.now() / 1000);
        const oldestEventTime = getEventSortTime(events[events.length - 1]) || now;
        const timeLimit = now - THIRTY_DAYS_SECONDS;

        // Continue if we got a good batch (>= 50) or if we're still within time window
        // The floor guard stops pagination once pages have fetched past the
        // 30-day limit even if relays keep returning (out-of-window) events.
        hasMore =
          (olderEvents.length >= 50 || oldestEventTime > timeLimit) &&
          (paginationFloorTs === null || paginationFloorTs > timeLimit);
        await cacheEvents();
      } else {
        // No valid events - check if we've exhausted the time window
        const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
        const now = Math.floor(Date.now() / 1000);
        const oldestEventTime = getEventSortTime(events[events.length - 1]) || now;
        const timeLimit = now - THIRTY_DAYS_SECONDS;

        // Stop if we've gone back 30 days, got no events, or pagination
        // already fetched past the time limit (all-duplicate pages).
        const windowAnchor = Math.min(
          paginationFloorTs ?? oldestEventTime,
          oldestEventTime
        );
        hasMore = windowAnchor > timeLimit && olderEvents.length > 0;
      }
      // Fix C: Cooldown based on filtered batch size — small results get longer cooldown
      loadMoreCooldownUntil = Date.now() + (validOlder.length < 10 ? 1500 : 500);
    } catch {
      // Load more failed — longer cooldown on error
      loadMoreCooldownUntil = Date.now() + 1500;
    } finally {
      loadingMore = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // RETRY LOGIC
  // ═══════════════════════════════════════════════════════════════

  async function retryWithDelay(attempts = 3, delay = 2000) {
    for (let i = 0; i < attempts; i++) {
      try {
        await loadFoodstrFeed(i === 0);
        if (!error) return;
      } catch {
        // Retry failed
      }

      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    error = true;
    loading = false;
  }

  function unmuteAuthor(pubkey: string): void {
    setDeviceMute($userPublickey, pubkey, false);
    invalidateMutedUsersCache();
    muteListStore.invalidate();
    muteListStore.load(true);
    void retryWithDelay();
  }

  // ═══════════════════════════════════════════════════════════════
  // CLEANUP
  // ═══════════════════════════════════════════════════════════════

  function stopSubscriptions() {
    // Stop all active subscriptions properly
    for (const sub of activeSubscriptions) {
      try {
        sub.stop();
      } catch {
        // Subscription already stopped - ignore
      }
    }
    activeSubscriptions = [];
    stopPeriodicContentRefresh();

    // Drop the queued realtime batch so the old subscription's events can't
    // flush into whatever feed is active when the 300ms debounce fires (tab
    // switch / relay switch). Un-mark them from seenEventIds first: they were
    // marked at queue time but never rendered, so leaving them marked would
    // suppress them for the rest of the session if redelivered.
    if (batchTimeout) {
      clearTimeout(batchTimeout);
      batchTimeout = null;
    }
    if (pendingEvents.length > 0) {
      // Not the ones a background refresh has put on screen since.
      const onScreen = new Set(events.map((e) => e.id));
      for (const e of pendingEvents) {
        if (!onScreen.has(e.id)) seenEventIds.delete(e.id);
      }
      pendingEvents = [];
    }
  }

  async function cleanup() {
    // Flush (not drop) the queued batch at destroy — preserves the
    // pre-existing behavior of persisting late realtime events to cache.
    // Must run BEFORE stopSubscriptions(), which now discards the queue.
    if (batchTimeout) {
      clearTimeout(batchTimeout);
      batchTimeout = null;
    }
    if (pendingEvents.length > 0) {
      await processBatch();
    }

    stopSubscriptions();

    // GCs the legacy compressed-cache feed snapshot (this feed no longer
    // reads or writes it; entries expire and get cleaned here).
    compressedCacheManager.invalidateStale();
  }

  // ═══════════════════════════════════════════════════════════════
  // ═══════════════════════════════════════════════════════════════
  // REPLY CONTEXT RESOLUTION
  // ═══════════════════════════════════════════════════════════════

  function getParentNoteId(event: NDKEvent): string | null {
    // NIP-22 comments: lowercase `e` parent, else the uppercase `E` root
    // (a top-level comment may carry only the root).
    if (event.kind === 1111) {
      const parentId = getReplyParentId(event);
      return parentId ? normalizeEventIdHex(parentId) : null;
    }

    // Get all e tags
    const eTags = event.tags.filter((tag) => Array.isArray(tag) && tag[0] === 'e');

    if (eTags.length === 0) return null;

    // Priority 1: Look for explicit 'reply' marker
    const replyTag = eTags.find((tag) => tag[3] === 'reply');
    if (replyTag?.[1]) return normalizeEventIdHex(String(replyTag[1]));

    // Priority 2: If there's a 'root' tag and other e tags, the non-root one is the reply target
    const rootTag = eTags.find((tag) => tag[3] === 'root');
    if (rootTag && eTags.length > 1) {
      // Find an e tag that's not the root
      const nonRootTag = eTags.find((tag) => tag[1] !== rootTag[1]);
      if (nonRootTag?.[1]) return normalizeEventIdHex(String(nonRootTag[1]));
    }

    // Priority 3: If only a root tag exists, this is a direct reply to root
    if (rootTag?.[1]) return normalizeEventIdHex(String(rootTag[1]));

    // Priority 4: Old style - any e tag indicates a reply (use the last one as it's typically the immediate parent)
    if (eTags.length > 0) {
      // Use the last e tag (typically the immediate parent in old convention)
      const last = eTags[eTags.length - 1]?.[1];
      if (last) return normalizeEventIdHex(String(last));
    }

    return null;
  }

  // Kind-1/1068 thread reply (mention-only and empty `e` tags don't count);
  // shared with the profile scope predicates in $lib/replyContext.
  function isReply(event: NDKEvent): boolean {
    return isThreadReply(event);
  }

  type ReplyContextResult = {
    authorName: string;
    authorPubkey: string;
    notePreview: string;
    previewImage?: string;
    noteId: string;
    error?: string;
  };

  // Micro-batcher for parent/quoted note lookups so cards rendered together
  // coalesce into a single NDK `fetchEvents({ ids: [...] })` round trip
  // instead of N individual `fetchEvent` queries + setInterval polling.
  const replyContextPromises = new Map<string, Promise<ReplyContextResult>>();
  const replyBatchWaiters = new Map<string, Array<(ev: NDKEvent | null) => void>>();
  let replyBatchTimer: ReturnType<typeof setTimeout> | null = null;

  function fetchParentEventBatched(eventId: string): Promise<NDKEvent | null> {
    return new Promise((resolve) => {
      const existing = replyBatchWaiters.get(eventId);
      if (existing) {
        existing.push(resolve);
      } else {
        replyBatchWaiters.set(eventId, [resolve]);
      }

      if (!replyBatchTimer) {
        replyBatchTimer = setTimeout(async () => {
          replyBatchTimer = null;
          const entries = Array.from(replyBatchWaiters.entries());
          replyBatchWaiters.clear();
          const ids = entries.map(([id]) => id);
          if (ids.length === 0) return;

          const byId = new Map<string, NDKEvent>();
          try {
            const fetched = await $ndk.fetchEvents({
              // A comment's parent can be another comment (kind 1111).
              kinds: [1, 1068, 1111] as number[],
              ids
            });
            for (const ev of fetched) {
              if (ev.id) byId.set(ev.id, ev);
            }
          } catch {
            // Individual waiters resolve with null below
          }

          for (const [id, callbacks] of entries) {
            const found = byId.get(id) ?? null;
            for (const cb of callbacks) cb(found);
          }
        }, 50);
      }
    });
  }

  const deletedNote = (noteId: string): ReplyContextResult => ({
    authorName: 'a deleted note',
    authorPubkey: '',
    notePreview: '',
    noteId,
    error: 'deleted'
  });

  // Resolve reply context (parent note author and preview)
  // Returns a promise that resolves with context info
  function resolveReplyContext(
    eventId: string,
    deleted: ReadonlySet<string>
  ): Promise<ReplyContextResult> {
    if (deleted.has(eventId)) return Promise.resolve(deletedNote(eventId));

    // Check cache first
    const cached = replyContextCache.get(eventId);
    if (cached && !cached.loading) {
      return Promise.resolve({
        authorName: cached.authorName,
        authorPubkey: cached.authorPubkey,
        notePreview: cached.notePreview,
        previewImage: cached.previewImage,
        noteId: cached.noteId,
        error: cached.error
      });
    }

    // Deduplicate concurrent callers for the same eventId
    const inFlight = replyContextPromises.get(eventId);
    if (inFlight) return inFlight;

    // Mark as loading
    replyContextCache.set(eventId, {
      authorName: '',
      authorPubkey: '',
      notePreview: '',
      noteId: eventId,
      loading: true
    });

    const promise = (async (): Promise<ReplyContextResult> => {
      try {
        const parentNote = await fetchParentEventBatched(eventId);

        if (!parentNote) {
          const error = 'deleted';
          replyContextCache.set(eventId, {
            authorName: 'a deleted note',
            authorPubkey: '',
            notePreview: '',
            noteId: eventId,
            loading: false,
            error
          });
          return {
            authorName: 'a deleted note',
            authorPubkey: '',
            notePreview: '',
            noteId: eventId,
            error
          };
        }

        const authorPubkey = parentNote.pubkey || parentNote.author?.hexpubkey;
        if (!authorPubkey) {
          throw new Error('No author pubkey found');
        }

        // Fetch author profile
        const author = $ndk.getUser({ hexpubkey: authorPubkey });
        await author.fetchProfile();

        // Get author name with proper fallback to bech32 npub
        let authorName: string;
        if (author.profile?.displayName) {
          authorName = author.profile.displayName;
        } else if (author.profile?.name) {
          authorName = author.profile.name;
        } else {
          // Fallback to bech32 npub format (not hex)
          const npub = nip19.npubEncode(authorPubkey);
          authorName = npub; // Use full npub, not truncated
        }

        // Get note preview. Profile mentions are resolved to display names
        // first (so the preview keeps them instead of dropping the nostr:
        // token), then the text itself is built by the shared $lib/notePreview
        // builder — the same stripping, paragraph-preserving and truncation
        // rules the Fresh feed's quote blocks use.
        const noteContent = previewContent(parentNote);
        const mentionNames = new Map<string, string>();
        const mentionTokens = [
          ...new Set(
            scanNostrRefs(noteContent)
              .filter(
                (r) => r.type === 'nostr' && (r.prefix === 'npub1' || r.prefix === 'nprofile1')
              )
              .map((r) => r.content)
          )
        ];
        await Promise.all(
          mentionTokens.map(async (token) => {
            try {
              const decoded = nip19.decode(token.replace(/^nostr:/, ''));
              const pk =
                decoded.type === 'npub'
                  ? (decoded.data as string)
                  : decoded.type === 'nprofile'
                    ? (decoded.data as { pubkey: string }).pubkey
                    : '';
              if (!pk || mentionNames.has(pk)) return;
              const mentioned = $ndk.getUser({ hexpubkey: pk });
              await mentioned.fetchProfile();
              const handle =
                mentioned.profile?.displayName ||
                mentioned.profile?.name ||
                nip19.npubEncode(pk).slice(0, 12) + '…';
              mentionNames.set(pk, handle);
            } catch {
              // Unresolvable mention: the builder drops it.
            }
          })
        );
        const notePreview = buildNotePreview(noteContent, { mentionNames });

        // First image in the quoted note, so the embed can show a media
        // preview rather than only stripped text.
        const previewImage = isSensitive(parentNote)
          ? undefined
          : getImageUrls(parentNote).find((u) => isImageUrl(u));

        const result: ReplyContextResult = {
          authorName,
          authorPubkey,
          notePreview,
          previewImage,
          noteId: eventId
        };

        // Cache result
        replyContextCache.set(eventId, {
          ...result,
          loading: false
        });

        return result;
      } catch {
        const error = 'Failed to load';
        replyContextCache.set(eventId, {
          authorName: 'a note',
          authorPubkey: '',
          notePreview: '',
          noteId: eventId,
          loading: false,
          error
        });
        return {
          authorName: 'a note',
          authorPubkey: '',
          notePreview: '',
          noteId: eventId,
          error: 'Failed to load'
        };
      } finally {
        replyContextPromises.delete(eventId);
      }
    })();

    replyContextPromises.set(eventId, promise);
    return promise;
  }

  function handlePostCopy(event: CustomEvent<{ noteUri: string }>) {
    // Copy handled by PostActionsMenu component
    console.log('Note URI copied:', event.detail.noteUri);
  }

  function handlePostShare(event: CustomEvent<{ url: string }>, noteEvent?: NDKEvent) {
    shareUrl = event.detail.url;
    shareTitle = 'Check out this post on Zap Cooking';
    shareImageUrl = '';
    shareImageBlob = null;
    shareModalEvent = noteEvent || null;
    isGeneratingShareImage = false;
    shareModalOpen = true;
  }

  async function generateShareModalImage() {
    if (!shareModalEvent || !browser) return;

    isGeneratingShareImage = true;

    try {
      const { resolveProfileByPubkey, formatDisplayName } = await import('$lib/profileResolver');

      // Get author info
      let authorName: string | undefined;
      let authorPicture: string | undefined;
      try {
        const profile = await resolveProfileByPubkey(
          getAuthorKey(shareModalEvent),
          $ndk
        );
        if (profile) {
          authorName = formatDisplayName(profile);
          authorPicture = profile.picture;
        }
      } catch (err) {
        console.warn('Failed to fetch author profile:', err);
      }

      // Check for referenced notes
      let referencedNote: ReferencedNote | undefined;
      try {
        const nostrRefs = extractNostrReferences(shareModalEvent.content || '');
        if (nostrRefs.length > 0) {
          const refEventId = decodeNostrReference(nostrRefs[0]);
          if (refEventId) {
            const refEvent = await $ndk.fetchEvent(refEventId);
            if (refEvent) {
              let refAuthorName: string | undefined;
              let refAuthorPicture: string | undefined;
              try {
                const refProfile = await resolveProfileByPubkey(
                  getAuthorKey(refEvent),
                  $ndk
                );
                if (refProfile) {
                  refAuthorName = formatDisplayName(refProfile);
                  refAuthorPicture = refProfile.picture;
                }
              } catch {
                // Continue without ref author info
              }

              referencedNote = {
                id: refEvent.id,
                content: previewContent(refEvent),
                authorName: refAuthorName,
                authorPicture: refAuthorPicture,
                authorPubkey: getAuthorKey(refEvent),
                timestamp: refEvent.created_at
              };
            }
          }
        }
      } catch (err) {
        console.warn('Failed to fetch referenced note:', err);
      }

      // Get engagement data
      const engagementStore = getEngagementStore(shareModalEvent.id);
      const engagementValue = get(engagementStore);
      const engagement: ShareEngagementData = {
        zaps: { totalAmount: engagementValue.zaps.totalAmount, count: engagementValue.zaps.count },
        reactions: { count: engagementValue.reactions.count },
        comments: { count: engagementValue.comments.count }
      };

      // Generate image
      const blob = await generateNoteImage(
        shareModalEvent,
        engagement,
        'square',
        false,
        authorName,
        authorPicture,
        referencedNote
      );

      if (blob) {
        shareImageBlob = blob;
        shareImageName = generateImageFilename(shareModalEvent);
      } else {
        // Show error to user
        imageGenerationError = 'Failed to generate image. Please try again.';
      }
    } catch (err) {
      console.error('Failed to generate share image:', err);
      imageGenerationError =
        err instanceof Error ? err.message : 'Failed to generate image. Please try again.';
    } finally {
      isGeneratingShareImage = false;
    }
  }

  async function handleDownloadImage(
    event: CustomEvent<{ event: NDKEvent; engagementData: ShareEngagementData }>
  ) {
    if (!browser) return;

    const noteEvent = event.detail.event;
    const engagement = event.detail.engagementData;

    isGeneratingImage = true;
    imageGenerationError = null;

    try {
      // Try to get author name and picture from profile cache
      let authorName: string | undefined;
      let authorPicture: string | undefined;
      const { resolveProfileByPubkey, formatDisplayName } = await import('$lib/profileResolver');

      try {
        const profile = await resolveProfileByPubkey(
          getAuthorKey(noteEvent),
          $ndk
        );
        if (profile) {
          authorName = formatDisplayName(profile);
          authorPicture = profile.picture;
        }
      } catch (err) {
        console.warn('Failed to fetch author profile for image:', err);
      }

      // Check for referenced notes (nostr:nevent or nostr:note)
      let referencedNote: ReferencedNote | undefined;
      try {
        const nostrRefs = extractNostrReferences(noteEvent.content || '');
        if (nostrRefs.length > 0) {
          const refEventId = decodeNostrReference(nostrRefs[0]);
          if (refEventId) {
            // Fetch the referenced event
            const refEvent = await $ndk.fetchEvent(refEventId);
            if (refEvent) {
              // Get the referenced note author's profile
              let refAuthorName: string | undefined;
              let refAuthorPicture: string | undefined;
              try {
                const refProfile = await resolveProfileByPubkey(
                  getAuthorKey(refEvent),
                  $ndk
                );
                if (refProfile) {
                  refAuthorName = formatDisplayName(refProfile);
                  refAuthorPicture = refProfile.picture;
                }
              } catch {
                // Continue without ref author info
              }

              referencedNote = {
                id: refEvent.id,
                content: previewContent(refEvent),
                authorName: refAuthorName,
                authorPicture: refAuthorPicture,
                authorPubkey: getAuthorKey(refEvent),
                timestamp: refEvent.created_at
              };
              console.log('[DownloadImage] Referenced note found:', referencedNote);
            }
          }
        }
      } catch (err) {
        console.warn('Failed to fetch referenced note:', err);
        // Continue without referenced note
      }

      // Generate image (default to square format)
      const blob = await generateNoteImage(
        noteEvent,
        engagement,
        'square',
        false,
        authorName,
        authorPicture,
        referencedNote
      );

      if (!blob) {
        throw new Error('Failed to generate image');
      }

      // Download the image directly
      const filename = generateImageFilename(noteEvent);
      const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

      if (isSafari) {
        // For Safari on iOS/macOS, try native share which lets user save to Photos
        if (navigator.share && navigator.canShare) {
          try {
            const file = new File([blob], filename, { type: 'image/png' });
            if (navigator.canShare({ files: [file] })) {
              await navigator.share({
                files: [file]
              });
              // Share completed (or cancelled) - don't do anything else
              return;
            }
          } catch (e) {
            // User cancelled or share failed - that's ok, just exit
            return;
          }
        }

        // Fallback for older Safari without share API: use data URL download
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          const a = document.createElement('a');
          a.href = dataUrl;
          a.download = filename;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          setTimeout(() => document.body.removeChild(a), 100);
        };
        reader.readAsDataURL(blob);
      } else {
        // Non-Safari: use blob URL
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        }, 100);
      }
    } catch (error) {
      console.error('Download image failed:', error);
      imageGenerationError = error instanceof Error ? error.message : 'Failed to generate image';
    } finally {
      isGeneratingImage = false;
    }
  }

  // Consolidated engagement info for rendering - avoids multiple store lookups
  interface EngagementRenderInfo {
    zapGlowTier: 'none' | 'soft' | 'medium' | 'bright';
    totalSats: number;
    zapCount: number;
  }

  // Constants for tier calculation - defined once, reused everywhere
  const GLOW_TIERS = ['none', 'soft', 'medium', 'bright'] as const;
  type GlowTier = (typeof GLOW_TIERS)[number];

  // Thresholds: [soft, medium, bright]
  const COUNT_THRESHOLDS = [3, 6, 9];
  const AMOUNT_THRESHOLDS = [500, 1000, 2000];
  const ESTIMATED_SATS_PER_ZAP = 200;

  // Reactive engagement cache - stores computed glow info per event
  let engagementGlowCache = new Map<string, EngagementRenderInfo>();
  let engagementSubscriptions = new Map<string, () => void>();
  let pendingCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Fast tier calculation - returns index 0-3 (none, soft, medium, bright)
  function getTierIndex(value: number, thresholds: number[]): number {
    if (value >= thresholds[2]) return 3; // bright
    if (value >= thresholds[1]) return 2; // medium
    if (value >= thresholds[0]) return 1; // soft
    return 0; // none
  }

  // Calculate glow tier from engagement data - optimized for speed
  function calculateEngagementInfo(data: EngagementData): EngagementRenderInfo {
    const zapCount = data.zaps?.count || 0;
    const totalSats = (data.zaps?.totalAmount || 0) / 1000; // Convert millisats to sats

    // Get tier from count (3/6/9 thresholds)
    const countTierIdx = getTierIndex(zapCount, COUNT_THRESHOLDS);

    // Get tier from amount (500/1000/2000 thresholds)
    // If no amount data yet, estimate from count
    const effectiveSats = totalSats > 0 ? totalSats : zapCount * ESTIMATED_SATS_PER_ZAP;
    const amountTierIdx = getTierIndex(effectiveSats, AMOUNT_THRESHOLDS);

    // Use whichever tier is higher
    const zapGlowTier = GLOW_TIERS[Math.max(countTierIdx, amountTierIdx)];

    return { zapGlowTier, totalSats, zapCount };
  }

  // Subscribe to an engagement store and update cache reactively
  function subscribeToEngagement(eventId: string): void {
    if (engagementSubscriptions.has(eventId)) return;

    // Cancel any pending cleanup for this eventId
    const pendingCleanup = pendingCleanupTimers.get(eventId);
    if (pendingCleanup) {
      clearTimeout(pendingCleanup);
      pendingCleanupTimers.delete(eventId);
    }

    const store = getEngagementStore(eventId);

    // Immediately read cached data (this loads from localStorage instantly)
    const initialData = get(store);
    const initialInfo = calculateEngagementInfo(initialData);
    engagementGlowCache.set(eventId, initialInfo);

    // Subscribe to future updates from relays
    const unsubscribe = store.subscribe((data) => {
      const newInfo = calculateEngagementInfo(data);
      const currentInfo = engagementGlowCache.get(eventId);

      // Only update if glow tier changed or sats increased (never decrease glow from cache)
      if (
        !currentInfo ||
        newInfo.zapGlowTier !== currentInfo.zapGlowTier ||
        newInfo.totalSats > currentInfo.totalSats
      ) {
        engagementGlowCache.set(eventId, newInfo);
        // Trigger Svelte reactivity - assignment to self
        engagementGlowCache = engagementGlowCache;
      }
    });

    engagementSubscriptions.set(eventId, unsubscribe);
  }

  // Unsubscribe from engagement updates
  function unsubscribeFromEngagement(eventId: string): void {
    const unsub = engagementSubscriptions.get(eventId);
    if (unsub) {
      unsub();
      engagementSubscriptions.delete(eventId);
    }
  }

  // Default engagement info - cached to avoid object allocation
  const DEFAULT_ENGAGEMENT_INFO: EngagementRenderInfo = Object.freeze({
    zapGlowTier: 'none' as const,
    totalSats: 0,
    zapCount: 0
  });

  // Get engagement info - reads from reactive cache
  // Glow disabled on community feed — skip subscription to save bandwidth
  function getEngagementRenderInfo(
    _eventId: string,
    _shouldSubscribe: boolean = true
  ): EngagementRenderInfo {
    return DEFAULT_ENGAGEMENT_INFO;
  }

  // Reload mute list when user changes; clear the food-test cache for the new identity.
  $: if ($userPublickey) {
    muteListStore.load();
    includeEventCache.clear();
  }

  // Cleanup subscriptions when events leave view
  // Debounced to avoid expensive Set creation on every scroll event
  let engagementCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  $: if (visibleNotes && events.length > 0) {
    // Debounce: run at most every 500ms instead of on every visibleNotes change
    if (engagementCleanupTimer) clearTimeout(engagementCleanupTimer);
    engagementCleanupTimer = setTimeout(() => {
      const visibleIds = new Set(events.map((e) => e.id).filter((id) => visibleNotes.has(id)));
      for (const eventId of engagementSubscriptions.keys()) {
        if (!visibleIds.has(eventId) && !pendingCleanupTimers.has(eventId)) {
          // Schedule cleanup with grace period (in case user scrolls back)
          const timer = setTimeout(() => {
            pendingCleanupTimers.delete(eventId);
            // Double-check still not visible before cleanup
            if (!visibleNotes.has(eventId)) {
              unsubscribeFromEngagement(eventId);
              engagementGlowCache.delete(eventId);
              // Release the note's persistent relay subscription and its
              // engagement dedupe sets — without this they grew for the
              // whole session, one set of structures per note ever
              // rendered (the module's designed eviction path, previously
              // never called).
              cleanupEngagement(eventId);
            }
          }, 30000); // 30 second grace period
          pendingCleanupTimers.set(eventId, timer);
        }
      }
    }, 500);
  }

  // Zap animation state
  let zapAnimatingNotes = new Set<string>();
  let zapAnimationTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

  function handleZapComplete(eventId: string, amount?: number) {
    // Optimistic bolt: the count and userZapped flip immediately (yellow
    // filled bolt + shimmer) before the engagement refetch confirms it.
    if ($userPublickey) {
      optimisticZapUpdate(eventId, (amount ?? 0) * 1000, $userPublickey);
      markSelfZapCompleted(eventId);
    }

    // Clear any existing timeout for this note
    const existingTimeout = zapAnimationTimeouts.get(eventId);
    if (existingTimeout) {
      clearTimeout(existingTimeout);
    }

    // Add to animating set
    zapAnimatingNotes.add(eventId);
    zapAnimatingNotes = zapAnimatingNotes;

    // Remove after animation completes (2 seconds)
    const timeout = setTimeout(() => {
      zapAnimatingNotes.delete(eventId);
      zapAnimatingNotes = zapAnimatingNotes;
      zapAnimationTimeouts.delete(eventId);
    }, 2000);

    zapAnimationTimeouts.set(eventId, timeout);

    // Refresh engagement data to show new zap
    if ($userPublickey) {
      fetchEngagement($ndk, eventId, $userPublickey);
    }
  }

  // Cleanup function for zap animation timeouts
  function cleanupZapAnimationTimeouts() {
    zapAnimationTimeouts.forEach((timeout) => clearTimeout(timeout));
    zapAnimationTimeouts.clear();
  }

  // Zap modal
  function openZapModal(event: NDKEvent) {
    selectedEvent = event;
    // Use setTimeout to allow component to mount before opening
    setTimeout(() => {
      zapModal = true;
    }, 0);
  }

  // Reply modal — the card's comment button opens the Monocomposer over the
  // feed (iOS parity) instead of navigating to the thread page.
  async function openReplyModal(event: NDKEvent) {
    if (!(await requireAuth({ kind: 'reply', reason: 'Sign in to reply' }))) return;
    openMonoReply({ parentEvent: event });
  }

  // Image modal — navigation, keyboard, and swipe live inside
  // MediaLightbox. Imeta alt text (NIP-92) rides along per image for
  // the lightbox's screen-reader labels.
  function openImageModal(
    _imageUrl: string,
    allImages: string[],
    index: number,
    altByUrl?: Map<string, string>,
    sourceEvent?: NDKEvent
  ) {
    selectedEventImages = allImages.map((url) => ({ url, alt: altByUrl?.get(url) || '' }));
    imageModalEvent = sourceEvent ?? null;
    selectedImageIndex = index;
    imageModalOpen = true;
  }

  function closeImageModal() {
    imageModalOpen = false;
    selectedEventImages = [];
    selectedImageIndex = 0;
  }

  // ═══════════════════════════════════════════════════════════════
  // LIFECYCLE
  // ═══════════════════════════════════════════════════════════════

  // Reactive statement: Handle filter mode changes
  // Especially important for members mode to ensure only members relay content
  // Skip initial trigger (when lastFilterMode is still 'global' on first mount)
  let isInitialized = false;
  let filterModeChangeInProgress = false;
  $: if (
    typeof window !== 'undefined' &&
    filterMode !== lastFilterMode &&
    isInitialized &&
    !filterModeChangeInProgress
  ) {
    (async () => {
      try {
        filterModeChangeInProgress = true;
        const previousMode = lastFilterMode;
        lastFilterMode = filterMode;

        // Clear pending posts state when switching tabs
        pendingNewEvents = [];
        showNewPostsButton = false;

        // If switching to members mode, force a complete refresh to ensure only target relay content
        if (filterMode === 'members') {
          // Stop all subscriptions immediately
          stopSubscriptions();

          // DON'T clear events here - loadFoodstrFeed handles clearing internally
          // Clearing here would wipe out cached data that loadFoodstrFeed loads
          // Just clear auxiliary state
          visibleNotes = new Set();
          renderedNotes = new Set();
          clearRenderZoneState();
          followedPubkeysForRealtime = [];

          // Force reload without cache to ensure fresh data from target relay only
          try {
            await loadFoodstrFeed(false);
          } catch (err) {
            console.error(`[Feed] Failed to load ${filterMode} feed:`, err);
            error = true;
            loading = false;
            // Don't throw - errors are handled gracefully
          }
        } else if (previousMode === 'members') {
          // When leaving members mode, use cache-first approach
          stopSubscriptions();
          visibleNotes = new Set();
          renderedNotes = new Set();
          clearRenderZoneState();

          // Try instant cache first — but a nearly-empty cache isn't
          // worth painting as the final state: one stale note plus a
          // background refresh that can fail leaves the feed stranded
          // at that note with a dead loader. Fall through to the full
          // load below instead.
          const cached = loadFromInstantCache(filterMode);
          const hydratedEvents = cached
            ? cached.events.map(hydrateFromCache).filter(passesFeedFilters)
            : [];

          if (hydratedEvents.length >= 5) {
            forgetSeen();
            paginationFloorTs = null;
            // Also drops a note that an earlier visit saved twice.
            events = dedupeAndSort(hydratedEvents);
            preseedRenderedNotes(20);
            loading = false;
            error = false;
            hasMore = true;
            loadingMore = false;

            console.log(`[Feed] Tab switch: Rendered ${events.length} cached events instantly`);

            // Background refresh; when it dies (Primal down, fetch
            // threw), fall back to the full relay load — the painted
            // cache must not be the last word.
            backgroundLoading = true;
            fetchFreshAndMerge()
              .then((outcome) => {
                if (outcome === 'failed' && !isDestroyed && filterMode === lastFilterMode) {
                  return loadFoodstrFeed(false);
                }
              })
              .catch(() => {
                /* loadFoodstrFeed handles its own errors */
              })
              .finally(() => (backgroundLoading = false));
            return;
          }

          // No cache - full load
          try {
            await loadFoodstrFeed(false);
            preseedRenderedNotes(20);
            if (events.length > 0) {
              saveToInstantCache(filterMode, events);
            }
          } catch (err) {
            console.error('[Feed] Failed to load feed after members mode:', err);
            error = true;
            loading = false;
            // Don't throw - errors are handled gracefully
          }
        } else {
          // Switching between global/following/replies - use cache-first approach
          stopSubscriptions();
          visibleNotes = new Set();
          renderedNotes = new Set();
          clearRenderZoneState();

          // Try instant cache first — but a nearly-empty cache isn't
          // worth painting as the final state: one stale note plus a
          // background refresh that can fail leaves the feed stranded
          // at that note with a dead loader. Fall through to the full
          // load below instead.
          const cached = loadFromInstantCache(filterMode);
          const hydratedEvents = cached
            ? cached.events.map(hydrateFromCache).filter(passesFeedFilters)
            : [];

          if (hydratedEvents.length >= 5) {
            forgetSeen();
            paginationFloorTs = null;
            // Also drops a note that an earlier visit saved twice.
            events = dedupeAndSort(hydratedEvents);
            preseedRenderedNotes(20);
            loading = false;
            error = false;
            hasMore = true;
            loadingMore = false;

            console.log(`[Feed] Tab switch: Rendered ${events.length} cached events instantly`);

            // Background refresh; when it dies (Primal down, fetch
            // threw), fall back to the full relay load — the painted
            // cache must not be the last word.
            backgroundLoading = true;
            fetchFreshAndMerge()
              .then((outcome) => {
                if (outcome === 'failed' && !isDestroyed && filterMode === lastFilterMode) {
                  return loadFoodstrFeed(false);
                }
              })
              .catch(() => {
                /* loadFoodstrFeed handles its own errors */
              })
              .finally(() => (backgroundLoading = false));
            return;
          }

          // No cache for this tab - do full load
          forgetSeen();
          paginationFloorTs = null;
          events = [];
          try {
            await loadFoodstrFeed(false);
            preseedRenderedNotes(20);
            if (events.length > 0) {
              saveToInstantCache(filterMode, events);
            }
          } catch (err) {
            console.error('[Feed] Failed to load feed on tab switch:', err);
            error = true;
            loading = false;
          }
        }
      } catch (err) {
        // Catch any unexpected errors in the reactive statement itself
        console.error('[Feed] Unexpected error during filter mode change:', err);
        error = true;
        loading = false;
      } finally {
        filterModeChangeInProgress = false;
      }
    })();
  }

  // Unregister function for relay switch callback
  let unregisterRelaySwitchCallback: (() => void) | null = null;

  onMount(async () => {
    portalTarget = document.body;
    // Mark as initialized after onMount runs to allow reactive statement to work
    // This prevents the reactive statement from triggering on initial mount
    isInitialized = true;
    lastFilterMode = filterMode;

    // Drop instant-cache entries written by earlier cache versions before any
    // read can run (all reads happen below / on later tab switches).
    purgeLegacyInstantCaches();

    // Load mute list if user is logged in
    if ($userPublickey) {
      muteListStore.load();
    }

    // Add scroll listener for "new posts" button behavior — on the app
    // scroller, which is what actually scrolls (see $lib/feed/scrollTop).
    if (typeof window !== 'undefined') {
      scrollTarget = feedScrollTarget();
      scrollTarget.addEventListener('scroll', handleFeedScroll, { passive: true });
      // Start from the real position: a remount while scrolled must not read as "at top".
      isScrolledToTop = isAtTop(feedScrollTop(scrollTarget instanceof HTMLElement ? scrollTarget : null));
    }

    // Register callback to stop subscriptions when relays are switched
    // This prevents stale subscriptions from the old relay set
    unregisterRelaySwitchCallback = onRelaySwitchStopSubscriptions(() => {
      console.log('[Feed] Relay switch detected - stopping subscriptions');
      stopSubscriptions();
      // Clear events to prevent showing stale data during switch
      events = [];
      forgetSeen();
      paginationFloorTs = null;
      clearRenderZoneState();
      loading = true;
      hasMore = true;
      loadingMore = false;
      pendingNewEvents = [];
      showNewPostsButton = false;
    });

    if (isAnyoneFeed()) {
      await loadFoodstrFeed(false);
      feedInitialLoadDone.set(true);
      return;
    }

    // Wait a moment for the list of what is hidden for everyone.
    const startedWith = filterMode;
    await hiddenListReady();
    if (isDestroyed) return;
    if (filterMode !== startedWith) {
      // The tab was switched meanwhile, and that loads its own feed.
      feedInitialLoadDone.set(true);
      return;
    }

    // For members mode OR profile view, load directly without cache
    // Profile view needs fresh data specific to that user, not cached global feed
    if (filterMode === 'members' || authorPubkey) {
      visibleNotes = new Set();
      renderedNotes = new Set();
      clearRenderZoneState();
      forgetSeen();
      paginationFloorTs = null;
      events = [];
      loading = true;
      try {
        await loadFoodstrFeed(false);
        if (authorPubkey) preseedRenderedNotes(20);
        console.log(
          `[Feed] Profile/special mode: Loaded ${events.length} events for ${authorPubkey || filterMode}`
        );
      } catch (err) {
        console.error(`[Feed] Failed to load ${authorPubkey ? 'profile' : filterMode} feed:`, err);
        error = true;
        loading = false;
      }
      return;
    }

    // ═══════════════════════════════════════════════════════════════
    // STALE-WHILE-REVALIDATE: Show cached content instantly, then refresh
    // ═══════════════════════════════════════════════════════════════

    // Step 1: Try to render cached content immediately (0ms perceived load).
    // Same threshold as the tab-switch path: a nearly-empty instant cache
    // isn't worth painting as the final state — one stale note plus a
    // refresh that can fail leaves the feed stranded at that note with a
    // dead loader (the reported symptom). Fall through to the full load.
    const cached = loadFromInstantCache(filterMode);
    const hydratedEvents = cached
      ? cached.events.map(hydrateFromCache).filter(passesFeedFilters)
      : [];

    if (hydratedEvents.length >= 5) {
      // Marks them as seen, and drops a note that an earlier visit saved twice.
      events = dedupeAndSort(hydratedEvents);
      preseedRenderedNotes(20);
      loading = false; // No loading spinner - we have content!
      feedInitialLoadDone.set(true);
      error = false;
      hasMore = true;
      loadingMore = false;
      lastEventTime = Math.max(...events.map(getEventSortTime));

      console.log(`[Feed] Rendered ${events.length} cached events instantly`);

      // Step 2: Fetch fresh content in background; if it dies (Primal
      // down, fetch threw), fall back to the full relay load — the
      // painted cache must not be the last word.
      backgroundLoading = true;
      try {
        const outcome = await fetchFreshAndMerge();
        if (outcome === 'failed' && !isDestroyed && filterMode === lastFilterMode) {
          await loadFoodstrFeed(false);
        }
      } finally {
        backgroundLoading = false;
      }

      return; // Done - we showed cached content and refreshed in background
    }

    // No usable cache - fall back to normal loading flow
    console.log('[Feed] No cache available, loading fresh');

    // Prewarm outbox cache in background (non-blocking)
    // This fetches relay configs for all follows, making subsequent loads faster
    if ($userPublickey) {
      prewarmOutboxCache($ndk, $userPublickey).catch(() => {
        // Ignore prewarm errors - it's just an optimization
      });
    }

    try {
      await retryWithDelay();
      preseedRenderedNotes(20);

      // Save to instant cache for next session
      if (events.length > 0) {
        saveToInstantCache(filterMode, events);
      }
      feedInitialLoadDone.set(true);
    } catch {
      loading = false;
      error = true;
      feedInitialLoadDone.set(true);
    }
  });

  onDestroy(async () => {
    // Remove scroll listener and clear throttle timer
    scrollTarget?.removeEventListener('scroll', handleFeedScroll);
    scrollTarget = null;
    if (scrollThrottleTimer) {
      clearTimeout(scrollThrottleTimer);
      scrollThrottleTimer = null;
    }

    // Unregister relay switch callback
    if (unregisterRelaySwitchCallback) {
      unregisterRelaySwitchCallback();
      unregisterRelaySwitchCallback = null;
    }

    if (engagementBatchTimeout) {
      clearTimeout(engagementBatchTimeout);
    }
    if (engagementPreloadTimeout) {
      clearTimeout(engagementPreloadTimeout);
    }
    if (engagementCleanupTimer) {
      clearTimeout(engagementCleanupTimer);
    }
    if (replyBatchTimer) {
      clearTimeout(replyBatchTimer);
      replyBatchTimer = null;
      replyBatchWaiters.clear();
    }

    // Shared per-feed observers (see teardownSharedObservers)
    teardownSharedObservers();

    // Prevent rAF callbacks from firing after destroy
    isDestroyed = true;

    // Clean up render zone batching
    if (renderUpdateRafId !== null) {
      cancelAnimationFrame(renderUpdateRafId);
      renderUpdateRafId = null;
    }

    // Clean up zap animation timeouts
    cleanupZapAnimationTimeouts();

    // Clear pending cleanup timers to prevent stale callbacks after navigation
    pendingCleanupTimers.forEach((timer) => clearTimeout(timer));
    pendingCleanupTimers.clear();

    // Unsubscribe all engagement store subscriptions, and release every
    // note's persistent engagement subscription and dedupe sets (the
    // 5-min idle reaper would eventually catch some of these; don't
    // keep streaming until then).
    for (const eventId of [...engagementSubscriptions.keys()]) {
      engagementSubscriptions.get(eventId)?.();
      cleanupEngagement(eventId);
    }
    engagementSubscriptions.clear();

    cleanupInfiniteScroll();
    await cleanup();
  });

  // Batched engagement fetching - preload rendered items, then update on visibility
  let engagementBatchTimeout: ReturnType<typeof setTimeout> | null = null;
  let lastBatchedIds = new Set<string>();
  let engagementPreloadTimeout: ReturnType<typeof setTimeout> | null = null;

  // Preload engagement only for rendered (near-viewport) events — not ALL events.
  // Note: NOT gated on `$userPublickey`. Per-card children (NoteTotalLikes,
  // NoteTotalComments, NoteRepost, NoteTotalZaps, ReactionPills) each call
  // fetchEngagement on mount regardless of sign-in state, so anonymous
  // viewers were paying the full per-card fan-out cost while signed-in
  // viewers got batched. The batch path (server counts API + NDK
  // subscription) doesn't require auth — userPublickey only feeds the
  // userReacted / userReposted flags, which stay false for anon users
  // either way. Letting the batch run for everyone warms/populates the
  // engagement store first, so subsequent per-card fetchEngagement calls can
  // see already-fetched fresh data and no-op instead of fanning out.
  $: if (
    typeof window !== 'undefined' &&
    $ndk &&
    events.length > 0 &&
    !loading &&
    renderedNotes.size > 0
  ) {
    // Clear any pending preload
    if (engagementPreloadTimeout) {
      clearTimeout(engagementPreloadTimeout);
    }

    // Only preload engagement for items near the viewport (in renderedNotes)
    engagementPreloadTimeout = setTimeout(async () => {
      const allEventIds = events
        .map((e) => e.id)
        .filter((id): id is string => Boolean(id) && renderedNotes.has(id));

      // Filter to only fetch events that aren't already fresh
      // Cached data loads instantly via getEngagementStore, so only preload if missing/stale
      const toPreload = allEventIds
        .filter((id) => {
          const store = getEngagementStore(id);
          const data = get(store);
          // Only preload if we don't have fresh cached data (cache is 24h, but check if less than 5 min = very fresh)
          return !(
            data.loading === false &&
            data.lastFetched &&
            Date.now() - data.lastFetched < 5 * 60 * 1000
          );
        })
        .filter((id) => !lastBatchedIds.has(id));

      if (toPreload.length > 0) {
        try {
          // Preload in batches of 20 for better performance
          for (let i = 0; i < toPreload.length; i += 20) {
            const batch = toPreload.slice(i, i + 20);
            batch.forEach((id) => lastBatchedIds.add(id));
            try {
              await batchFetchEngagement($ndk, batch, $userPublickey);
            } catch (err) {
              batch.forEach((id) => lastBatchedIds.delete(id));
              throw err;
            }
            // Small delay between batches to avoid overwhelming
            if (i + 20 < toPreload.length) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
        } catch (err) {
          console.error('[Feed] Engagement preload error:', err);
        }
      }
    }, 200); // Small delay to let cached data load first
  }

  // VISIBILITY UPDATE: When items become visible, ensure they're fresh.
  // Same anon-friendly rationale as the preload reactive above — batching
  // benefits everyone, not just logged-in users.
  $: if (typeof window !== 'undefined' && $ndk && visibleNotes.size > 0 && events.length > 0) {
    // Debounce batch fetching to avoid too many calls
    if (engagementBatchTimeout) {
      clearTimeout(engagementBatchTimeout);
    }

    engagementBatchTimeout = setTimeout(async () => {
      // Extract event IDs that are visible and haven't been batched yet
      const eventIds = events
        .filter((e) => e.id && visibleNotes.has(e.id) && !lastBatchedIds.has(e.id))
        .map((e) => e.id)
        .filter(Boolean) as string[];

      if (eventIds.length > 0) {
        eventIds.forEach((id) => lastBatchedIds.add(id));
        try {
          await batchFetchEngagement($ndk, eventIds, $userPublickey);
        } catch (err) {
          eventIds.forEach((id) => lastBatchedIds.delete(id));
          console.error('[Feed] Batch engagement fetch error:', err);
        }
      }
    }, 100); // 100ms debounce
  }

  // Reactive statement to handle filter mode changes
  // Note: Filter mode changes are handled by the reactive statement above
</script>

<FeedErrorBoundary>
  <div class="max-w-2xl mx-auto">
    <!-- Note: Refresh indicator is handled by PullToRefresh component on the page -->

    <!-- Background loading indicator (subtle, centered at top) - only show if no new posts button -->
    {#if backgroundLoading && !showNewPostsButton}
      <div
        class="fixed top-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 bg-[var(--color-light-bg-secondary,var(--color-card))]/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-lg"
        style="border: 1px solid var(--color-input-border)"
      >
        <div
          class="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin"
        ></div>
        <span class="text-xs" style="color: var(--color-caption)">Updating...</span>
      </div>
    {/if}

    <!-- New posts button (shown when user is scrolled down and new posts arrive) -->
    {#if showNewPostsButton && newPostCount > 0}
      <div class="fixed top-4 left-1/2 -translate-x-1/2 z-50">
        <button
          on:click={loadPendingPosts}
          class="py-2 px-4 bg-action text-on-action rounded-full shadow-lg hover:bg-action-hover transition-all flex items-center gap-2"
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M5 10l7-7m0 0l7 7m-7-7v18"
            />
          </svg>
          {newPostCount} new {newPostCount === 1 ? 'post' : 'posts'}
        </button>
      </div>
    {/if}

    {#if foodToggleVisible && !hideFoodToggle}
      <div class="flex items-center justify-end gap-2 px-2 sm:px-0 mb-4">
        {#if foodFilterEnabled}
          <span class="text-sm">
            🍳 <span class="text-caption">Only</span><span
              class="font-bold"
              style="color: var(--color-text-primary)">Food</span
            >
          </span>
        {:else}
          <span class="text-sm text-caption">All posts</span>
        {/if}
        <button
          on:click={() => setFoodFilter(!foodFilterEnabled)}
          class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors {foodFilterEnabled
            ? 'bg-action'
            : 'bg-accent-gray'}"
        >
          <span
            class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform {foodFilterEnabled
              ? 'translate-x-6'
              : 'translate-x-1'}"
          />
        </button>
      </div>
    {/if}

    {#if (filterMode === 'following' || filterMode === 'replies') && $userPublickey === ''}
      <div
        class="mb-4 p-4 bg-accent-gray rounded-lg"
        style="border: 1px solid var(--color-input-border)"
      >
        <p class="text-sm" style="color: var(--color-text-primary)">
          <a href="/login" class="font-medium underline hover:opacity-80">Log in</a> to see {filterMode ===
          'following'
            ? 'posts from people you follow'
            : 'replies from people you follow'}.
        </p>
      </div>
    {/if}

    {#if !authorPubkey && filterMode !== 'replies'}
      <SendingPosts arrived={events} />
    {/if}

    {#if loading}
      <div class="space-y-6">
        {#each Array(3) as _}
          <FeedPostSkeleton />
        {/each}
      </div>
    {:else if error}
      <div class="py-12 text-center">
        <div class="max-w-sm mx-auto space-y-6">
          <div style="color: var(--color-caption)">
            <svg
              class="h-12 w-12 mx-auto mb-4 opacity-50"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              ></path>
            </svg>
            <p class="text-lg font-medium">Unable to load cooking posts</p>
            <p class="text-sm">Please check your connection and try again.</p>
          </div>
          <button
            on:click={() => retryWithDelay()}
            class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
          >
            Retry Connection
          </button>
        </div>
      </div>
    {:else if events.length === 0}
      <div class="py-12 text-center">
        <div class="max-w-sm mx-auto space-y-6">
          {#if authorPubkey && $mutedPubkeys.has(authorPubkey)}
            <!-- Muted user message -->
            <div style="color: var(--color-caption)">
              <svg
                class="h-12 w-12 mx-auto mb-4 opacity-50"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
                ></path>
              </svg>
              <p class="text-lg font-medium">This user is muted</p>
              <p class="text-sm">You won't see posts from this user in your feeds.</p>
            </div>
            <button
              on:click={() => {
                if (authorPubkey) {
                  unmuteAuthor(authorPubkey);
                }
              }}
              class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
            >
              Unmute User
            </button>
          {:else}
            <!-- No posts found message. Split by the predicate that decides
                 what is actually true: is a filter hiding posts, or are there
                 none? Copy per OUTBOX/FEED_EMPTY_STATE_COPY_2026_07_30.md. -->
            <div style="color: var(--color-caption)">
              <div class="text-6xl mx-auto mb-4" aria-hidden="true">{emptyFoodEmoji}</div>
              {#if authorPubkey}
                <!-- Profile view: one cook, not the follow graph -->
                {#if foodFilterEnabled}
                  <p class="text-lg font-medium">No cooking posts found</p>
                  <p class="text-sm">
                    This cook hasn't posted anything tagged as cooking. Turn off Only Food above to
                    see everything they've posted.
                  </p>
                {:else if authorHasLongform || authorHasRecipes}
                  <p class="text-lg font-medium">No standard posts found</p>
                  <p class="text-sm">{authorEmptyCopy}</p>
                  {#if authorHasLongform}
                    <button
                      on:click={() => dispatch('view-reads')}
                      class="mt-3 px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
                    >
                      View their Reads
                    </button>
                  {/if}
                {:else if authorScope === 'replies'}
                  <p class="text-lg font-medium">No replies yet</p>
                  <p class="text-sm">This cook hasn't replied to anything yet.</p>
                {:else}
                  <p class="text-lg font-medium">No posts yet</p>
                  <p class="text-sm">This cook hasn't posted anything yet.</p>
                {/if}
              {:else if filterMode === 'following' || filterMode === 'replies'}
                {#if foodFilterEnabled}
                  <p class="text-lg font-medium">No cooking posts found</p>
                  <p class="text-sm">
                    Only Food is hiding everything else here. Turn it off above to see all posts.
                  </p>
                {:else}
                  <p class="text-lg font-medium">No posts yet</p>
                  <p class="text-sm">
                    {filterMode === 'replies'
                      ? 'Nobody you follow has replied to anything recently.'
                      : 'Nobody you follow has posted recently.'}
                    <a href="/explore" class="underline hover:opacity-80">
                      Find more cooks to follow
                    </a>.
                  </p>
                {/if}
              {:else if filterMode === 'members'}
                <!-- Members feed: not covered by the copy review; unchanged. -->
                <p class="text-lg font-medium">No cooking posts found</p>
                <p class="text-sm">
                  Try posting with cooking tags like #foodstr, #cook, #cooking, etc.
                </p>
              {:else}
                <!-- Global Food: no toggle is rendered here, so there is no
                     filter to point at — a load gap is the honest explanation. -->
                <p class="text-lg font-medium">No cooking posts right now</p>
                <p class="text-sm">
                  Check back soon — new recipes and food posts get shared throughout the day.
                </p>
              {/if}
            </div>
            {#if foodToggleVisible && foodFilterEnabled}
              <!-- Refresh does not clear a filter; the toggle does. Same handler
                   as the switch above the feed. -->
              <button
                on:click={() => setFoodFilter(false)}
                class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
              >
                Show all posts
              </button>
            {:else if !foodToggleVisible}
              <button
                on:click={() => retryWithDelay()}
                class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
              >
                Refresh Feed
              </button>
            {/if}
          {/if}
        </div>
      </div>
    {:else}
      <div class="space-y-3 w-full">
        {#each events as event, eventIndex (event.id)}
          <div
            use:renderZoneAction={event.id}
            class="feed-post-wrapper"
            style={!renderedNotes.has(event.id) && measuredHeights.has(event.id)
              ? `height: ${measuredHeights.get(event.id)}px;`
              : ''}
          >
            {#if renderedNotes.has(event.id)}
              <!-- Get engagement info - always check cache, subscribe only when visible -->
              {@const isVisible = visibleNotes.has(event.id)}
              {@const engagementInfo = getEngagementRenderInfo(event.id, isVisible)}
              <!-- Glow/animation disabled on community feed to reduce bandwidth -->
              <!-- {@const isZapAnimating = zapAnimatingNotes.has(event.id)} -->
              <!-- {@const zapGlowTier = engagementInfo.zapGlowTier} -->
              <!-- svelte-ignore a11y-no-noninteractive-element-to-interactive-role -->
              <article
                class="w-full cursor-pointer"
                on:click={(e) => gotoNoteFromCard(e, event)}
                role="link"
                tabindex="0"
                on:keydown|self={(e) => {
                  if (e.key === 'Enter') {
                    void openNote(event);
                  }
                }}
              >
                {#if getRepostedBy(event)}
                  {@const reposterPubkey = getRepostedBy(event) || ''}
                  <a
                    href="/user/{nip19.npubEncode(reposterPubkey)}"
                    class="flex items-center gap-1.5 text-xs mb-3 px-2 sm:px-0 hover:opacity-80 transition-opacity"
                    style="color: var(--color-caption)"
                    on:click|stopPropagation
                  >
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                      />
                    </svg>
                    <span>Reposted by</span>
                    <!--
                  Use CustomName (renders <span>) here, not AuthorName which
                  renders a <button>. Nesting <button> inside <a> is invalid
                  HTML and breaks keyboard / screen-reader behavior.
                -->
                    <CustomName pubkey={reposterPubkey} className="text-xs font-medium" interactive={false} />
                  </a>
                {/if}

                <!-- User header with avatar and name -->
                <div class="flex items-center justify-between mb-3 px-2 sm:px-0">
                  <div class="flex items-center space-x-3 flex-1 min-w-0">
                    {#if !hideAvatar}
                      <a
                        href="/user/{nip19.npubEncode(getAuthorKey(event))}"
                        class="flex-shrink-0 cursor-pointer"
                        on:click|stopPropagation={() =>
                          goto(
                            `/user/${nip19.npubEncode(getAuthorKey(event))}`
                          )}
                      >
                        <Avatar pubkey={getAuthorKey(event)} size={40} />
                      </a>
                    {/if}

                    <div class="flex items-center space-x-2 flex-wrap min-w-0">
                      {#if !hideAuthorName}
                        <!-- truncate + min-w-0 lets a long display name shrink with an
                         ellipsis instead of pushing the timestamp onto a new line
                         (or worse, splitting "about 3 hours ago" mid-phrase). -->
                        <AuthorName {event} className="font-semibold text-sm truncate min-w-0" />
                        <span class="text-sm flex-shrink-0" style="color: var(--color-caption)"
                          >·</span
                        >
                      {/if}
                      <span
                        class="text-sm whitespace-nowrap flex-shrink-0"
                        style="color: var(--color-caption)"
                      >
                        {event.created_at ? formatTimeAgo(event.created_at) : 'Unknown time'}
                      </span>
                      <!-- Client attribution moved into the engagement drawer
                           (iOS drawer parity), same as the thread page. -->
                      <PowBadge id={event.id} tags={event.tags} />
                    </div>
                  </div>

                  <!-- Post actions menu (top right) -->
                  <div class="flex-shrink-0 ml-2">
                    <PostActionsMenu
                      {event}
                      on:copy={(e) => {
                        selectedEvent = event;
                        handlePostCopy(e);
                      }}
                      on:share={(e) => {
                        selectedEvent = event;
                        handlePostShare(e, event);
                      }}
                      on:downloadImage={handleDownloadImage}
                    />
                  </div>
                </div>

                <!-- Main content area - full width below header -->
                <div class="px-2 sm:px-0">
                  <!-- Reply context (orange bracket at top for replies) -->
                  {#if isReply(event) || isEventRootedComment(event)}
                    {@const parentNoteId = getParentNoteId(event)}
                    {#if parentNoteId}
                      {@const parentHref = noteHrefFromEventId(parentNoteId, eventTagRelayHint(event, parentNoteId))}
                      {#if parentHref}
                        {#await resolveReplyContext(parentNoteId, $hiddenPosts)}
                          <!-- Loading state -->
                          <div class="parent-quote-embed mb-3">
                            <div class="parent-quote-loading">
                              <div class="w-4 h-4 bg-accent-gray rounded-full animate-pulse"></div>
                              <div class="h-3 bg-accent-gray rounded w-20 animate-pulse"></div>
                            </div>
                          </div>
                        {:then context}
                          <!-- Always-visible embedded parent quote -->
                          <a
                            href={parentHref}
                            class="parent-quote-embed mb-3 block hover:opacity-90 transition-opacity"
                            on:click|stopPropagation
                          >
                            <div class="parent-quote-header">
                              {#if context.authorPubkey}
                                <Avatar pubkey={context.authorPubkey} size={16} />
                              {/if}
                              <span class="parent-quote-author">
                                {#if context.error === 'deleted'}
                                  <span class="italic">deleted note</span>
                                {:else if context.error === 'Failed to load'}
                                  a note
                                {:else}
                                  {context.authorName.startsWith('npub')
                                    ? context.authorName.substring(0, 12) + '...'
                                    : context.authorName}
                                {/if}
                              </span>
                            </div>
                            {#if context.notePreview && !context.error}
                              <p class="parent-quote-content">{context.notePreview}</p>
                            {/if}
                            {#if context.previewImage && !context.error}
                              <img
                                src={getOptimizedImageUrl(context.previewImage)}
                                class="parent-quote-image"
                                loading="lazy"
                                alt=""
                              />
                            {/if}
                            <span class="parent-quote-link"> View full thread → </span>
                          </a>
                        {:catch}
                          <!-- Fallback - simple link -->
                          <a href={parentHref} class="parent-quote-embed mb-3 block">
                            <div class="parent-quote-header">
                              <svg
                                class="w-4 h-4"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path
                                  stroke-linecap="round"
                                  stroke-linejoin="round"
                                  stroke-width="2"
                                  d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"
                                />
                              </svg>
                              <span class="parent-quote-author">Replying to a note</span>
                            </div>
                          </a>
                        {/await}
                      {:else}
                        <div class="parent-quote-embed mb-3">
                          <div class="parent-quote-header">
                            <span class="parent-quote-author">Replying to a note</span>
                          </div>
                        </div>
                      {/if}
                    {/if}
                  {/if}

                  <!-- Content - strip quoted note reference if present to avoid bubble embed -->
                  <SensitiveCover {event}>
                  {#if event.kind === 1068}
                    <PollDisplay {event} />
                  {:else if hasQuotedNote(event)}
                    {@const cleanContent = getContentWithoutMedia(
                      getContentWithoutQuote(event.content)
                    )}
                    {#if cleanContent}
                      <div
                        class="text-sm leading-relaxed mb-3"
                        style="color: var(--color-text-primary)"
                      >
                        <NoteContent content={cleanContent} {event} />
                      </div>
                    {/if}
                  {:else if getContentWithoutMedia(event.content)}
                    {@const cleanContent = getContentWithoutMedia(event.content)}
                    <div
                      class="text-sm leading-relaxed mb-3"
                      style="color: var(--color-text-primary)"
                    >
                      <NoteContent content={cleanContent} {event} />
                    </div>
                  {/if}

                  <!-- Quoted note embed (appears below user's content) -->
                  {#if hasQuotedNote(event)}
                    {@const quoted = getQuotedNote(event)}
                    {#if quoted && quoted.address}
                      <!-- NIP-18 address quote (kind:pubkey:d): an
                           addressable video — fetch it by coordinate and
                           render the player card. -->
                      <div class="mb-3">
                        <VideoEmbedCard
                          coordinate={quoted.address}
                          relayHints={quoted.hint ? [quoted.hint] : []}
                        />
                      </div>
                    {:else if quoted && quoted.id}
                      {@const quotedHref = noteHrefFromEventId(quoted.id, quoted.hint)}
                      {#if quotedHref}
                        {#await resolveReplyContext(quoted.id, $hiddenPosts)}
                          <!-- Loading state -->
                          <div class="parent-quote-embed mb-3">
                            <div class="parent-quote-loading">
                              <div class="w-4 h-4 bg-accent-gray rounded-full animate-pulse"></div>
                              <div class="h-3 bg-accent-gray rounded w-20 animate-pulse"></div>
                            </div>
                          </div>
                        {:then context}
                          <!-- Quoted note with orange bracket style -->
                          <a
                            href={quotedHref}
                            class="parent-quote-embed mb-3 block hover:opacity-90 transition-opacity"
                            on:click|stopPropagation
                          >
                            <div class="parent-quote-header">
                              {#if context.authorPubkey}
                                <Avatar pubkey={context.authorPubkey} size={16} />
                              {/if}
                              <span class="parent-quote-author">
                                {#if context.error === 'deleted'}
                                  <span class="italic">deleted note</span>
                                {:else if context.error === 'Failed to load'}
                                  a note
                                {:else}
                                  {context.authorName.startsWith('npub')
                                    ? context.authorName.substring(0, 12) + '...'
                                    : context.authorName}
                                {/if}
                              </span>
                            </div>
                            {#if context.notePreview && !context.error}
                              <p class="parent-quote-content">{context.notePreview}</p>
                            {/if}
                            {#if context.previewImage && !context.error}
                              <img
                                src={getOptimizedImageUrl(context.previewImage)}
                                class="parent-quote-image"
                                loading="lazy"
                                alt=""
                              />
                            {/if}
                            <span class="parent-quote-link"> View quoted note → </span>
                          </a>
                        {:catch}
                          <!-- Fallback - simple link -->
                          <a href={quotedHref} class="parent-quote-embed mb-3 block">
                            <div class="parent-quote-header">
                              <svg
                                class="w-4 h-4"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path
                                  stroke-linecap="round"
                                  stroke-linejoin="round"
                                  stroke-width="2"
                                  d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"
                                />
                              </svg>
                              <span class="parent-quote-author">Quoting a note</span>
                            </div>
                          </a>
                        {/await}
                      {:else}
                        <div class="parent-quote-embed mb-3">
                          <div class="parent-quote-header">
                            <span class="parent-quote-author">Quoting a note</span>
                          </div>
                        </div>
                      {/if}
                    {/if}
                  {/if}

                  {#if getImageUrlsCached(event).length > 0}
                    {@const mediaUrls = getImageUrlsCached(event)}

                    <!-- Swipeable gallery: peeking 4:5 tiles with a count
                     badge; a single photo fills a cropped 4:3 preview.
                     The lightbox only renders images, so it gets an
                     images-only list (videos play inline in their
                     tiles) with the index remapped accordingly. -->
                    <div class="mb-3">
                      <CheffyMediaReview {event}>
                        <MediaCarousel
                          items={mediaUrls}
                          optimizeUrl={getOptimizedImageUrl}
                          priority={eventIndex === 0}
                          altByUrl={imetaAltByUrl(event)}
                          onItemClick={(url) => {
                            const imageUrls = mediaUrls.filter((u) => isImageUrl(u));
                            const imageIndex = imageUrls.indexOf(url);
                            openImageModal(
                              url,
                              imageUrls,
                              imageIndex >= 0 ? imageIndex : 0,
                              imetaAltByUrl(event),
                              event
                            );
                          }}
                        />
                      </CheffyMediaReview>
                    </div>
                  {/if}
                  </SensitiveCover>

                  <!-- Reaction pills row -->
                  {#if visibleNotes.has(event.id)}
                    <div class="px-2 sm:px-0">
                      <NoteReactionPills {event} autoFetch={false} />
                    </div>
                  {/if}

                  <!-- Zap pills row: above action icons to avoid cutoff on the right.
                       NoteTotalZaps hides itself when the author has no lud16. -->
                  {#if visibleNotes.has(event.id)}
                    <div class="px-2 sm:px-0">
                      <NoteTotalZaps
                        {event}
                        onZapClick={() => openZapModal(event)}
                        showPills={true}
                        onlyPills={true}
                        maxPills={10}
                        autoFetch={false}
                      />
                    </div>
                  {/if}

                  <div
                    class="flex items-center justify-between flex-wrap gap-2 px-2 sm:px-0 py-1"
                    use:lazyLoadAction={event.id}
                  >
                    <!-- Order mirrors the iOS bar: reply · heart · repost · zap. -->
                    <div class="flex items-center gap-8 flex-shrink-0">
                      {#if visibleNotes.has(event.id)}
                        <div class="post-action-btn">
                          <NoteTotalComments
                            {event}
                            onComment={() => openReplyModal(event)}
                            autoFetch={false}
                          />
                        </div>

                        <div class="post-action-btn">
                          <NoteTotalLikes {event} autoFetch={false} />
                        </div>

                        <div class="post-action-btn">
                          <NoteRepost {event} autoFetch={false} />
                        </div>

                        <div class="post-action-btn">
                          <NoteTotalZaps
                            {event}
                            onZapClick={() => openZapModal(event)}
                            showPills={false}
                            autoFetch={false}
                          />
                        </div>
                      {:else}
                        <span class="text-caption p-1.5 opacity-40">♡</span>
                        <span class="text-caption p-1.5 opacity-40">💬</span>
                        <span class="text-caption p-1.5 opacity-40">🔁</span>
                        <span class="text-caption p-1.5 opacity-40">⚡</span>
                      {/if}
                    </div>

                    {#if visibleNotes.has(event.id)}
                      <div class="ml-auto flex items-center gap-0.5">
                        <div class="post-action-btn post-action-btn--icon">
                          <NoteBookmark {event} />
                        </div>
                        <PostEngagementToggle
                          expanded={expandedEngagements.has(event.id)}
                          on:toggle={() => toggleEngagementDrawer(event.id)}
                        />
                      </div>
                    {/if}
                  </div>

                  {#if visibleNotes.has(event.id)}
                    <div class="px-2 sm:px-0">
                      <PostEngagementDrawer {event} open={expandedEngagements.has(event.id)} />
                    </div>
                  {/if}

                  <div class="px-2 sm:px-0">
                    {#if visibleNotes.has(event.id)}
                      <CommentThread variant="feed" {event} />
                    {/if}
                  </div>
                </div>
              </article>
            {:else}
              <div
                style="height: 380px; contain: strict;"
                aria-hidden="true"
              ></div>
            {/if}
          </div>
        {/each}

        <!-- Infinite scroll sentinel - triggers automatic loading -->
        {#if hasMore}
          <div bind:this={loadMoreSentinel} class="py-4 text-center">
            {#if loadingMore}
              <LoadingState type="spinner" size="lg" text="Loading more posts..." showText={true} />
            {:else}
              <!-- Show button as fallback, but infinite scroll will auto-trigger -->
              <button
                on:click={loadMore}
                class="px-4 py-2 bg-input rounded-lg hover:bg-accent-gray transition-colors"
                style="color: var(--color-text-primary)"
              >
                Load More
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </div>
</FeedErrorBoundary>

{#if selectedEvent}
  <ZapModal
    bind:open={zapModal}
    event={selectedEvent}
    on:zap-complete={(e) => selectedEvent && handleZapComplete(selectedEvent.id, e.detail?.amount)}
  />
{/if}

<ShareModal
  bind:open={shareModalOpen}
  url={shareUrl}
  title={shareTitle}
  imageUrl={shareImageUrl}
  imageBlob={shareImageBlob}
  imageName={shareImageName}
  isGeneratingImage={isGeneratingShareImage}
  onGenerateImage={shareModalEvent ? generateShareModalImage : null}
  authorPubkey={shareModalEvent
    ? getAuthorKey(shareModalEvent)
    : ''}
  note={shareModalEvent}
/>

<!-- Image generation loading overlay -->
{#if isGeneratingImage}
  <div
    class="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
    style="backdrop-filter: blur(4px);"
    on:click={() => (isGeneratingImage = false)}
    role="button"
    tabindex="0"
    on:keydown={(e) => e.key === 'Escape' && (isGeneratingImage = false)}
  >
    <div
      class="bg-input rounded-lg p-6 max-w-sm mx-4 text-center"
      style="border: 1px solid var(--color-input-border);"
      on:click|stopPropagation
      role="dialog"
    >
      <div
        class="animate-spin rounded-full h-10 w-10 border-b-2 border-yellow-500 mx-auto mb-3"
      ></div>
      <p class="text-base font-semibold mb-1" style="color: var(--color-text-primary);">
        Generating image...
      </p>
      <p class="text-xs mb-3" style="color: var(--color-text-secondary);">
        This may take a few seconds
      </p>
      <button
        on:click={() => (isGeneratingImage = false)}
        class="text-xs px-3 py-1.5 rounded bg-[var(--color-input-bg)] hover:bg-accent-gray text-[var(--color-text-primary)] transition"
      >
        Cancel
      </button>
    </div>
  </div>
{/if}

{#if imageGenerationError}
  <div
    class="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
    style="backdrop-filter: blur(4px);"
    on:click={() => (imageGenerationError = null)}
  >
    <div
      class="bg-input rounded-lg p-6 max-w-sm mx-4"
      style="border: 1px solid var(--color-input-border);"
      on:click|stopPropagation
    >
      <p class="text-lg font-semibold mb-2 text-red-500">Error</p>
      <p class="text-sm mb-4" style="color: var(--color-text-primary);">
        {imageGenerationError}
      </p>
      <button
        on:click={() => (imageGenerationError = null)}
        class="w-full px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
      >
        Close
      </button>
    </div>
  </div>
{/if}

{#if imageModalOpen && portalTarget}
  <div use:portal={portalTarget}>
    <MediaLightbox
      images={selectedEventImages}
      blurhashByUrl={blurhashMapFor(imageModalEvent)}
      bind:index={selectedImageIndex}
      onClose={closeImageModal}
    />
  </div>
{/if}

<style>
  /* Fix A & E: Height-stable feed post wrapper with browser rendering optimization */
  .feed-post-wrapper {
    contain: layout style;
    content-visibility: auto;
    contain-intrinsic-size: auto 400px;
    /* Each note is its own card on a sunken (slightly darker) surface, no
       border — easier to scan mixed-length notes without hairline clutter. */
    padding: 1.125rem 1.25rem;
    background-color: var(--color-card-sunken);
    border-radius: 1rem;
    /* Horizontal padding exposed so full-bleed media (image galleries) can
       pull out to the card edges. */
    --media-bleed-x: 1.25rem;
  }

  /* Carousel touch behavior - allow both vertical (feed) and horizontal (carousel) scrolling */
  /* Parent quote embed - always visible */
  .parent-quote-embed {
    padding: 0.5rem 0.75rem;
    background: var(--color-light-input-bg, var(--color-input));
    border-left: 3px solid var(--color-primary, #f97316);
    border-radius: 0.375rem;
  }

  .parent-quote-header {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    margin-bottom: 0.25rem;
  }

  .parent-quote-author {
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
  }

  .parent-quote-content {
    /* Read like actual embedded content, not a buried gray teaser. */
    font-size: 0.9375rem;
    color: var(--color-text-primary);
    line-height: 1.5;
    margin: 0 0 0.375rem 0;
    overflow-wrap: anywhere;
    word-break: break-word;
    /* The preview keeps the author's paragraph breaks (see $lib/notePreview);
       the line-clamp below still caps the visible height. */
    white-space: pre-wrap;
    display: -webkit-box;
    -webkit-line-clamp: 6;
    line-clamp: 6;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  /* Media preview from the quoted note. */
  .parent-quote-image {
    display: block;
    width: 100%;
    max-height: 220px;
    object-fit: cover;
    border-radius: 0.375rem;
    margin: 0 0 0.375rem 0;
  }

  /* De-emphasized now that the content itself carries the embed — the
     whole quote card is the click target. */
  .parent-quote-link {
    font-size: 0.6875rem;
    font-weight: 500;
    color: var(--color-text-secondary);
    opacity: 0.75;
  }

  .parent-quote-loading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  /* Zap-popular post golden border animation */
  .zap-popular-post {
    animation: golden-pulse 3s ease-in-out infinite;
    transition: all 0.3s ease;
  }

  @keyframes golden-pulse {
    0%,
    100% {
      box-shadow:
        0 0 20px rgba(251, 191, 36, 0.4),
        0 0 40px rgba(251, 191, 36, 0.2);
    }
    50% {
      box-shadow:
        0 0 30px rgba(251, 191, 36, 0.6),
        0 0 60px rgba(251, 191, 36, 0.3);
    }
  }

  /* Tiered zap glow effects - amber/gold glow for dark mode */
  /* Tier 1: Soft glow (>500 sats) - Gentle amber hint */
  .zap-glow-soft {
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(251, 191, 36, 0.03) 0%, transparent 100%);
    box-shadow:
      0 0 15px rgba(251, 191, 36, 0.25),
      0 0 30px rgba(251, 191, 36, 0.12),
      inset 0 0 20px rgba(251, 191, 36, 0.03);
    border: none !important;
    transition: all 0.5s ease-in-out;
    margin: 0.25rem 0 1rem 0;
    padding: 0.75rem !important;
    padding-bottom: 1.5rem !important;
    overflow-x: hidden; /* Prevent horizontal overflow of content */
    max-width: 100%; /* Ensure it doesn't exceed container */
  }

  /* Tier 2: Medium glow (>1000 sats) - Noticeable warm glow */
  .zap-glow-medium {
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(251, 191, 36, 0.05) 0%, transparent 100%);
    box-shadow:
      0 0 20px rgba(251, 191, 36, 0.35),
      0 0 40px rgba(251, 191, 36, 0.18),
      0 0 60px rgba(251, 191, 36, 0.08),
      inset 0 0 30px rgba(251, 191, 36, 0.04);
    border: none !important;
    transition: all 0.5s ease-in-out;
    margin: 0.25rem 0 1.5rem 0;
    padding: 0.75rem !important;
    padding-bottom: 2rem !important;
    overflow-x: hidden; /* Prevent horizontal overflow of content */
    max-width: 100%; /* Ensure it doesn't exceed container */
  }

  /* Tier 3: Bright glow (>2000 sats) - Prominent golden aura */
  .zap-glow-bright {
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(251, 191, 36, 0.08) 0%, rgba(245, 158, 11, 0.03) 100%);
    box-shadow:
      0 0 25px rgba(251, 191, 36, 0.45),
      0 0 50px rgba(251, 191, 36, 0.25),
      0 0 75px rgba(251, 191, 36, 0.12),
      0 0 100px rgba(251, 191, 36, 0.06),
      inset 0 0 40px rgba(251, 191, 36, 0.05);
    border: none !important;
    transition: all 0.5s ease-in-out;
    animation: subtle-glow-pulse 4s ease-in-out infinite;
    margin: 0.25rem 0 2rem 0;
    padding: 0.75rem !important;
    padding-bottom: 2.5rem !important;
    overflow-x: hidden; /* Prevent horizontal overflow of content */
    max-width: 100%; /* Ensure it doesn't exceed container */
  }

  /* Subtle pulse animation for highest tier */
  @keyframes subtle-glow-pulse {
    0%,
    100% {
      box-shadow:
        0 0 25px rgba(251, 191, 36, 0.45),
        0 0 50px rgba(251, 191, 36, 0.25),
        0 0 75px rgba(251, 191, 36, 0.12),
        0 0 100px rgba(251, 191, 36, 0.06),
        inset 0 0 40px rgba(251, 191, 36, 0.05);
    }
    50% {
      box-shadow:
        0 0 35px rgba(251, 191, 36, 0.55),
        0 0 60px rgba(251, 191, 36, 0.3),
        0 0 85px rgba(251, 191, 36, 0.15),
        0 0 110px rgba(251, 191, 36, 0.08),
        inset 0 0 50px rgba(251, 191, 36, 0.07);
    }
  }

  /* Light mode: More visible orange glow (when .dark is NOT present) */
  :global(html:not(.dark)) .zap-glow-soft {
    background: linear-gradient(135deg, rgba(249, 115, 22, 0.08) 0%, transparent 100%);
    box-shadow:
      0 0 15px rgba(249, 115, 22, 0.4),
      0 0 30px rgba(249, 115, 22, 0.2),
      inset 0 0 20px rgba(249, 115, 22, 0.05);
  }

  :global(html:not(.dark)) .zap-glow-medium {
    background: linear-gradient(135deg, rgba(249, 115, 22, 0.1) 0%, transparent 100%);
    box-shadow:
      0 0 20px rgba(249, 115, 22, 0.5),
      0 0 40px rgba(249, 115, 22, 0.28),
      0 0 60px rgba(249, 115, 22, 0.15),
      inset 0 0 30px rgba(249, 115, 22, 0.06);
  }

  :global(html:not(.dark)) .zap-glow-bright {
    background: linear-gradient(135deg, rgba(249, 115, 22, 0.12) 0%, rgba(234, 88, 12, 0.06) 100%);
    box-shadow:
      0 0 25px rgba(249, 115, 22, 0.6),
      0 0 50px rgba(249, 115, 22, 0.35),
      0 0 75px rgba(249, 115, 22, 0.18),
      0 0 100px rgba(249, 115, 22, 0.1),
      inset 0 0 40px rgba(249, 115, 22, 0.07);
    animation: subtle-glow-pulse-light 4s ease-in-out infinite;
  }

  @keyframes subtle-glow-pulse-light {
    0%,
    100% {
      box-shadow:
        0 0 25px rgba(249, 115, 22, 0.6),
        0 0 50px rgba(249, 115, 22, 0.35),
        0 0 75px rgba(249, 115, 22, 0.18),
        0 0 100px rgba(249, 115, 22, 0.1),
        inset 0 0 40px rgba(249, 115, 22, 0.07);
    }
    50% {
      box-shadow:
        0 0 35px rgba(249, 115, 22, 0.7),
        0 0 60px rgba(249, 115, 22, 0.4),
        0 0 85px rgba(249, 115, 22, 0.22),
        0 0 110px rgba(249, 115, 22, 0.12),
        inset 0 0 50px rgba(249, 115, 22, 0.09);
    }
  }

  /* Remove bottom border from articles that come before glowing articles */
  article:has(+ .zap-glow-soft),
  article:has(+ .zap-glow-medium),
  article:has(+ .zap-glow-bright) {
    border-bottom: none !important;
    margin-bottom: 1rem;
  }

  /* Accessibility: Respect user preference for reduced motion */
  @media (prefers-reduced-motion: reduce) {
    .zap-glow-bright {
      animation: none;
    }
  }

  /* Lightning bolt rain animation ⚡️ */
  .zap-bolt-animation {
    position: relative;
    border-radius: 12px;
    overflow: hidden;
    animation: zap-flash-bg 0.15s ease-out;
  }

  /* Lightning flash background */
  @keyframes zap-flash-bg {
    0% {
      background-color: rgba(255, 215, 0, 0.3);
    }
    100% {
      background-color: transparent;
    }
  }

  /* Container for lightning bolts */
  .zap-bolt-animation::before {
    content: '⚡️⚡️⚡️⚡️⚡️⚡️⚡️⚡️';
    position: absolute;
    top: -40px;
    left: 0;
    right: 0;
    font-size: 24px;
    letter-spacing: 8px;
    text-align: center;
    animation: lightning-rain 0.6s ease-in forwards;
    pointer-events: none;
    z-index: 20;
    filter: drop-shadow(0 0 8px rgba(255, 215, 0, 0.9)) drop-shadow(0 0 15px rgba(255, 215, 0, 0.6));
    opacity: 0;
  }

  /* Second wave of lightning - staggered */
  .zap-bolt-animation::after {
    content: '⚡️⚡️⚡️⚡️⚡️⚡️';
    position: absolute;
    top: -30px;
    left: 15%;
    right: 15%;
    font-size: 20px;
    letter-spacing: 12px;
    text-align: center;
    animation: lightning-rain 0.7s ease-in 0.1s forwards;
    pointer-events: none;
    z-index: 19;
    filter: drop-shadow(0 0 6px rgba(255, 215, 0, 0.8)) drop-shadow(0 0 12px rgba(255, 215, 0, 0.5));
    opacity: 0;
  }

  @keyframes lightning-rain {
    0% {
      opacity: 0;
      transform: translateY(0) scaleY(0.5);
    }
    15% {
      opacity: 1;
      transform: translateY(20px) scaleY(1.2);
    }
    30% {
      opacity: 1;
      transform: translateY(60px) scaleY(1);
    }
    50% {
      opacity: 0.9;
      transform: translateY(120px) scaleY(0.9);
    }
    70% {
      opacity: 0.6;
      transform: translateY(200px) scaleY(0.8);
    }
    100% {
      opacity: 0;
      transform: translateY(350px) scaleY(0.5);
    }
  }

  /* Golden border pulse effect */
  .zap-bolt-animation {
    box-shadow:
      0 0 0 2px rgba(255, 215, 0, 0.8),
      0 0 20px rgba(255, 215, 0, 0.6),
      0 0 40px rgba(255, 215, 0, 0.3),
      inset 0 0 30px rgba(255, 215, 0, 0.1);
    animation:
      zap-flash-bg 0.15s ease-out,
      zap-border-pulse 2s ease-out forwards;
  }

  @keyframes zap-border-pulse {
    0% {
      box-shadow:
        0 0 0 3px rgba(255, 215, 0, 1),
        0 0 30px rgba(255, 215, 0, 0.8),
        0 0 60px rgba(255, 215, 0, 0.5),
        inset 0 0 40px rgba(255, 215, 0, 0.2);
    }
    30% {
      box-shadow:
        0 0 0 2px rgba(255, 215, 0, 0.8),
        0 0 20px rgba(255, 215, 0, 0.6),
        0 0 40px rgba(255, 215, 0, 0.3),
        inset 0 0 25px rgba(255, 215, 0, 0.1);
    }
    100% {
      box-shadow:
        0 0 0 0px rgba(255, 215, 0, 0),
        0 0 0px rgba(255, 215, 0, 0),
        0 0 0px rgba(255, 215, 0, 0),
        inset 0 0 0px rgba(255, 215, 0, 0);
    }
  }
</style>
