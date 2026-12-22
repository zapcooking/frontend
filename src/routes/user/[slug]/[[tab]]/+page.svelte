<script lang="ts">
  import { updateFollows, followErrorMessage } from '$lib/followUpdate';
  import { requireAuth, isSignedIn } from '$lib/auth/requireAuth';
  import { showToast } from '$lib/toast';
  import { ndk, userPublickey, userProfilePictureOverride } from '$lib/nostr';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import type { NDKFilter, NDKUser, NDKUserProfile } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import ZapModal from '../../../../components/ZapModal.svelte';
  import Feed from '../../../../components/Feed.svelte';
  import { validateMarkdownTemplate } from '$lib/recipeValidator';
  import { buildPoolRelaySet } from '$lib/eventFetch';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { browser } from '$app/environment';
  import Avatar from '../../../../components/Avatar.svelte';
  import LiveAvatar from '../../../../components/streams/LiveAvatar.svelte';
  import LiveBadge from '../../../../components/streams/LiveBadge.svelte';
  import CustomName from '../../../../components/CustomName.svelte';
  import Button from '../../../../components/Button.svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import UserPlusIcon from 'phosphor-svelte/lib/UserPlus';
  import ChatCircleIcon from 'phosphor-svelte/lib/ChatCircle';
  import SpeakerSlashIcon from 'phosphor-svelte/lib/SpeakerSlash';
  import SpeakerSimpleSlashIcon from 'phosphor-svelte/lib/SpeakerSimpleSlash';
  import UsersIcon from 'phosphor-svelte/lib/Users';
  import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
  import SpinnerIcon from 'phosphor-svelte/lib/SpinnerGap';
  import { muteListStore, mutedPubkeys } from '$lib/muteListStore';
  import { setPubkeyMuted } from '$lib/muteToggle';
  import { requestProvider } from 'webln';
  import { canOneTapZap, sendOneTapZap } from '$lib/oneTapZap';
  import ProfileEditModal from '../../../../components/ProfileEditModal.svelte';
  import ParsedBio from '../../../../components/ParsedBio.svelte';
  import ProfileDrafts from '../../../../components/ProfileDrafts.svelte';
  import Modal from '../../../../components/Modal.svelte';
  import FoodstrFeedOptimized from '../../../../components/FoodstrFeedOptimized.svelte';
  import FollowersModal from '../../../../components/FollowersModal.svelte';
  import NoteContent from '../../../../components/NoteContent.svelte';
  import ShareMyRecipesAction from '../../../../components/ShareMyRecipesAction.svelte';
  import FloppyDiskIcon from 'phosphor-svelte/lib/FloppyDisk';
  import PlayIcon from 'phosphor-svelte/lib/Play';
  import PushPinIcon from 'phosphor-svelte/lib/PushPin';
  import MagnifyingGlassIcon from 'phosphor-svelte/lib/MagnifyingGlass';
  import { onMount, onDestroy } from 'svelte';
  import { RECIPE_TAGS, isHiddenRecipeEvent } from '$lib/consts';
  import { foodFilterSetting } from '$lib/foodFilterSettings';
  import { fetchPinnedNoteIds, userPinnedNoteIds } from '$lib/pinnedNotes';
  import RecipeCard from '../../../../components/RecipeCard.svelte';
  import { withoutMuted } from '$lib/muteFilter';
  import ArticleFeed from '../../../../components/ArticleFeed.svelte';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import MembershipBeltBadge from '../../../../components/MembershipBeltBadge.svelte';
  import { fetchUserStatsFromPrimal, getPrimalCache, type PrimalUserStats } from '$lib/primalCache';
  import LazarusRecoveryModal from '../../../../components/LazarusRecoveryModal.svelte';
  import ArrowCounterClockwiseIcon from 'phosphor-svelte/lib/ArrowCounterClockwise';
  import MuteListEditor from '../../../../components/MuteListEditor.svelte';
  import ProfileSheet from '../../../../components/ProfileSheet.svelte';
  import { normalizeAltBreaks } from '$lib/feed/imeta';
  import { readableLongformText } from '$lib/structuredLongform';
  import { kitchenPagesFlag, kitchenPathOf } from '$lib/stores/kitchenPages';

  let hexpubkey: string | undefined = undefined;
  let events: NDKEvent[] = [];
  let user: NDKUser | null = null;
  let profile: NDKUserProfile | null = null;
  let loaded = false;
  let zapModal = false;
  let followRecoveryModal = false;
  let isZapping = false;

  // Tab state: 'recipes' | 'posts' | 'replies' | 'media' | 'reads' | 'following' | 'drafts' | 'muted'
  // Recipes is the default. The active tab is mirrored to the URL as
  // /user/<npub>/<tab> (see setTab) so any section can be deep-linked.
  const PROFILE_TABS = [
    'recipes',
    'posts',
    'replies',
    'media',
    'reads',
    'following',
    'drafts',
    'muted'
  ] as const;
  type ProfileTab = (typeof PROFILE_TABS)[number];
  const DEFAULT_TAB: ProfileTab = 'recipes';

  function parseProfileTab(value: string | null | undefined): ProfileTab | null {
    if (!value) return null;
    if (!PROFILE_TABS.includes(value as ProfileTab)) return null;
    // Owner-only tabs: blocked once the profile is known to be someone else's.
    // Unresolved (hexpubkey undefined) is allowed — on a hard load of
    // /user/<own npub>/drafts the tab param is read before the profile
    // resolves, and the drafts/muted content itself falls back safely.
    if ((value === 'drafts' || value === 'muted') && hexpubkey && $userPublickey !== hexpubkey)
      return null;
    return value as ProfileTab;
  }

  let activeTab: ProfileTab = DEFAULT_TAB;

  function setTab(tab: ProfileTab) {
    activeTab = tab;
    goto(`/user/${$page.params.slug}/${tab}`, {
      replaceState: true,
      noScroll: true,
      keepFocus: true
    });
  }

  // The "All posts / Only Food" toggle lives in the tab-bar row so its
  // height never shifts tab content. The mounted notes feed (posts or
  // replies) owns the filter logic; this just drives it.
  function toggleFoodFilter() {
    const next = !$foodFilterSetting;
    const feed = activeTab === 'replies' ? foodstrRepliesFeedComponent : foodstrFeedComponent;
    feed?.setFoodFilter(next);
  }

  // Reads tab state (longform articles)
  let readsEvents: NDKEvent[] = [];
  let readsLoaded = false;
  let loadingMoreReads = false;
  let hasMoreReads = true;
  let oldestReadsTime: number | null = null;
  let readsSentinel: HTMLElement;

  // Media tab state
  type MediaItem = {
    event: NDKEvent;
    url: string;
    type: 'image' | 'video';
    /** NIP-92 imeta alt text, when the authoring client attached one. */
    alt?: string;
  };
  let mediaItems: MediaItem[] = [];
  let mediaLoaded = false;
  let loadingMoreMedia = false;
  let hasMoreMedia = true;
  let oldestMediaTime: number | null = null;
  let mediaSentinel: HTMLElement;

  // Profile stats from Primal
  let profileStats: PrimalUserStats | null = null;

  // Following tab state
  type FollowingProfile = {
    pubkey: string;
    npub: string;
    name: string;
    picture?: string;
    nip05?: string;
    about?: string;
  };
  let followingProfiles: FollowingProfile[] = [];
  let followingAllPubkeys: string[] = [];
  let followingPageOffset = 0;
  let followingLoadingMore = false;
  let followingLoaded = false;
  let followingLoading = false;
  let followingCount: number | null = null;
  let followingFetchFailed = false;
  const FOLLOWING_PAGE_SIZE = 50;

  // Infinite scroll state for recipes
  let hasMoreRecipes = true;
  let loadingMoreRecipes = false;
  let oldestRecipeTime: number | null = null;
  let recipeSentinel: HTMLElement;
  let postsSentinel: HTMLElement;
  let repliesSentinel: HTMLElement;
  let foodstrFeedComponent: FoodstrFeedOptimized;
  let foodstrRepliesFeedComponent: FoodstrFeedOptimized;

  // Phase 4: Followers modal, profile search, and NIP-51 pinned notes (kind:10001)
  let followersModalOpen = false;
  let profileSearchQuery = '';
  let pinnedNotes: NDKEvent[] = [];
  let pinnedLoadedFor = '';

  async function loadPinnedNotesForProfile(targetPubkey: string) {
    if (!targetPubkey || !$ndk) return;
    pinnedLoadedFor = targetPubkey;
    pinnedNotes = [];
    try {
      const ids = await fetchPinnedNoteIds($ndk, targetPubkey);
      if (targetPubkey === $userPublickey) {
        userPinnedNoteIds.set(new Set(ids));
      }
      if (ids.length === 0) return;
      const fetched = await Promise.race([
        $ndk.fetchEvents({ ids: ids.slice(0, 5), kinds: [1] }),
        new Promise<Set<NDKEvent>>((resolve) => setTimeout(() => resolve(new Set()), 3500))
      ]);
      const byId = new Map<string, NDKEvent>();
      for (const ev of fetched) {
        if (ev.id) byId.set(ev.id.toLowerCase(), ev);
      }
      if (pinnedLoadedFor === targetPubkey) {
        pinnedNotes = ids.map((id) => byId.get(id)).filter((e): e is NDKEvent => Boolean(e));
      }
    } catch {
      // Ignore pinned note fetch errors
    }
  }

  $: if (browser && hexpubkey && hexpubkey !== pinnedLoadedFor && $ndk) {
    profileSearchQuery = '';
    void loadPinnedNotesForProfile(hexpubkey);
  }

  $: filteredRecipeEvents = profileSearchQuery.trim()
    ? events.filter((ev) => {
        const q = profileSearchQuery.trim().toLowerCase();
        const title = (ev.tags.find((t) => t[0] === 'title')?.[1] || '').toLowerCase();
        const summary = (ev.tags.find((t) => t[0] === 'summary')?.[1] || '').toLowerCase();
        const tagMatch = ev.tags.some(
          (t) => t[0] === 't' && typeof t[1] === 'string' && t[1].toLowerCase().includes(q)
        );
        return (
          title.includes(q) ||
          summary.includes(q) ||
          (ev.content || '').toLowerCase().includes(q) ||
          tagMatch
        );
      })
    : events;

  // Posts feed resolved to nothing: preview the author's recipes and
  // reads under the empty state so the section is never a dead end.
  let postsFeedEmpty = false;
  // 3 = one full row of the preview grid (grid-cols-2 sm:grid-cols-3); a
  // fourth card would orphan onto a second row at sm+.
  const RECIPE_PREVIEW_COUNT = 3;
  const READS_PREVIEW_COUNT = 2;

  // Empty tabs greet with a random emoji instead of an outline icon.
  // Picked once per page load.
  const MEDIA_EMPTY_EMOJIS = ['📷', '📸', '🎥', '🎬', '🎨'];
  const mediaEmptyEmoji = MEDIA_EMPTY_EMOJIS[Math.floor(Math.random() * MEDIA_EMPTY_EMOJIS.length)];
  // Empty Following tab: wayfinding and togetherness symbols.
  const FOLLOWING_EMPTY_EMOJIS = ['🗺️', '🧭', '🫂', '👣', '👥'];
  const followingEmptyEmoji =
    FOLLOWING_EMPTY_EMOJIS[Math.floor(Math.random() * FOLLOWING_EMPTY_EMOJIS.length)];
  const READS_EMPTY_EMOJIS = ['📚', '📖', '👓', '🕶️'];
  const readsEmptyEmoji = READS_EMPTY_EMOJIS[Math.floor(Math.random() * READS_EMPTY_EMOJIS.length)];
  $: previewRecipes = withoutMuted(
    $muteListStore.muteList,
    events.filter((e) => !isHiddenRecipeEvent(e))
  ).slice(0, RECIPE_PREVIEW_COUNT);
  // Reads for the preview reuse the Reads tab's loader — once fetched,
  // switching to the tab shows the same list with no refetch.
  $: if (postsFeedEmpty && activeTab === 'posts' && hexpubkey && !readsLoaded) {
    loadReads();
  }

  let recipeObserver: IntersectionObserver | null = null;
  let postsObserver: IntersectionObserver | null = null;
  let repliesObserver: IntersectionObserver | null = null;
  let readsObserver: IntersectionObserver | null = null;
  let mediaObserver: IntersectionObserver | null = null;

  // Bio expand/collapse state
  let bioExpanded = false;

  // Follow state
  let isFollowing = false;
  let followLoading = false;
  let currentFollowTags: string[][] = []; // Preserve full tag structure ['p', pubkey, relay?, petname?]
  let currentFollowContent: string = ''; // Preserve relay configuration from content

  // Mute state
  let isMuted = false;
  let muteLoading = false;
  let mutedUsers: string[] = [];

  let avatarRefreshKey = 0; // Used to force Avatar remount after a profile edit

  // Profile edit modal state
  let profileEditModal = false;

  // Track slug changes and reload data when navigating between profiles
  let currentSlug: string | undefined;
  $: if (browser && $page.params.slug && $page.params.slug !== currentSlug) {
    currentSlug = $page.params.slug;
    loadData();
  }

  /** The cook's public page (/kitchen/<name>), when they have one. */
  let kitchenPath: string | null = null;
  // Below loadData() on purpose: hexpubkey is set there, and a statement above it
  // wouldn't run again.
  $: void findKitchenPage($kitchenPagesFlag ? hexpubkey : undefined);
  async function findKitchenPage(of: string | undefined) {
    kitchenPath = null;
    const path = of ? await kitchenPathOf(of) : null;
    if (of === hexpubkey) kitchenPath = path;
  }

  // Handle /user/<npub>/<tab> deep links, plus the legacy ?tab= query form.
  $: {
    const tabParam = $page.params.tab ?? $page.url.searchParams.get('tab');
    const tab = parseProfileTab(tabParam);
    if (tab) {
      activeTab = tab;
    }
    // Redirect old 'lists' tab to cookbook
    if (tabParam === 'lists') {
      goto('/my-kitchen');
    }
  }

  // Check follow status when user logs in or profile changes
  $: if ($userPublickey && hexpubkey) {
    checkFollowStatus();
    checkMuteStatus();
  }

  async function loadData(forceRefresh = false) {
    try {
      events = [];
      profile = {};
      hexpubkey = undefined;
      loaded = false;
      // Honor a tab in the URL (deep link / refresh); otherwise default to Recipes
      activeTab =
        parseProfileTab($page.params.tab ?? $page.url.searchParams.get('tab')) ?? DEFAULT_TAB;
      // Reset pagination state
      hasMoreRecipes = true;
      loadingMoreRecipes = false;
      oldestRecipeTime = null;
      // Reset reads state
      readsEvents = [];
      readsLoaded = false;
      hasMoreReads = true;
      oldestReadsTime = null;
      // Reset media state
      mediaItems = [];
      mediaLoaded = false;
      loadingMoreMedia = false;
      hasMoreMedia = true;
      oldestMediaTime = null;
      if (mediaObserver) {
        mediaObserver.disconnect();
        mediaObserver = null;
      }
      // Reset bio expanded state
      bioExpanded = false;
      // Reset profile stats
      profileStats = null;
      // Reset following tab state
      followingProfiles = [];
      followingAllPubkeys = [];
      followingPageOffset = 0;
      followingLoadingMore = false;
      followingLoaded = false;
      followingLoading = false;
      followingCount = null;
      followingFetchFailed = false;
      // Reset mute state
      isMuted = false;
      mutedUsers = [];
      // Note: We don't reset userProfilePictureOverride here since it's a global store
      // that should persist until the user logs out or the session ends
      console.log('loadData', forceRefresh ? '(force refresh)' : '');

      if ($page.params.slug?.startsWith(`npub1`)) {
        hexpubkey = nip19.decode($page.params.slug).data.toString();
      } else if ($page.params.slug) {
        goto(`/user/${nip19.npubEncode($page.params.slug)}`);
        return;
      } else {
        throw new Error('Invalid user slug');
      }

      if (hexpubkey) {
        // load user
        const u = $ndk.getUser({ pubkey: hexpubkey });

        // If force refresh, fetch profile metadata directly from relays
        if (forceRefresh) {
          console.log('[loadData] Force refreshing profile from relays...');
          const profileFilter: NDKFilter = {
            kinds: [0],
            authors: [hexpubkey],
            limit: 1
          };
          const profileEvents = await $ndk.fetchEvents(profileFilter);
          const latestProfile = Array.from(profileEvents).sort(
            (a, b) => (b.created_at || 0) - (a.created_at || 0)
          )[0];
          if (latestProfile) {
            try {
              const profileData = JSON.parse(latestProfile.content);
              profile = profileData;
              console.log('[loadData] Fresh profile:', profileData);
            } catch (e) {
              console.error('[loadData] Failed to parse profile:', e);
            }
          }
        } else {
          const p = await u.fetchProfile();
          if (p) {
            profile = p;
          }
        }
        user = u;

        // load recipes (initial load with smaller limit for pagination)
        let filter: NDKFilter = {
          authors: [hexpubkey],
          limit: 20,
          kinds: [30023],
          '#t': RECIPE_TAGS
        };

        // Explicit pool relay set: with the outbox model on, an `authors` REQ is routed only to
        // the author's NIP-65 relays, not where this app publishes. See buildPoolRelaySet in $lib/eventFetch.ts.
        let subscription = $ndk.subscribe(filter, undefined, buildPoolRelaySet($ndk));

        subscription.on('event', (ev: NDKEvent) => {
          if (isDeletedEvent(ev)) return;
          if (validateMarkdownTemplate(ev.content) != null) {
            events.push(ev);
            events = events;
          }
        });

        subscription.on('eose', () => {
          subscription.stop();
          loaded = true;
          // Sort events by created_at and set oldestRecipeTime for pagination
          if (events.length > 0) {
            events.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            const oldestEvent = events[events.length - 1];
            if (oldestEvent?.created_at) {
              oldestRecipeTime = oldestEvent.created_at;
            }
          }
          // If we got fewer than 20 recipes, there are no more
          hasMoreRecipes = events.length >= 20;
        });

        // Check follow status and mute status if logged in
        if ($userPublickey) {
          checkFollowStatus();
          checkMuteStatus();
        }

        // Fetch profile stats (follower/following counts) from Primal
        const requestedHexpubkey = hexpubkey;
        fetchUserStatsFromPrimal(requestedHexpubkey).then((stats) => {
          if (stats && requestedHexpubkey === hexpubkey) {
            profileStats = stats;
          }
        });
      }
    } catch (error) {
      console.error('Error in loadData:', error);
      // Set default values on error
      events = [];
      profile = {};
      loaded = true;
    }
  }

  async function checkFollowStatus() {
    if (!$userPublickey || !hexpubkey) return;

    try {
      // Fetch the logged-in user's contact list (kind:3)
      const filter: NDKFilter = {
        authors: [$userPublickey],
        kinds: [3],
        limit: 1
      };

      const contactEvents = await $ndk.fetchEvents(filter);
      const contactList = Array.from(contactEvents)[0];

      if (contactList) {
        // Preserve full tags structure (includes relay hints and petnames)
        currentFollowTags = contactList.tags.filter((tag) => tag[0] === 'p');
        // Preserve content (contains relay configuration)
        currentFollowContent = contactList.content || '';

        // Check if we're following this user
        const followedPubkeys = currentFollowTags.map((tag) => tag[1]);
        isFollowing = followedPubkeys.includes(hexpubkey);
      } else {
        currentFollowTags = [];
        currentFollowContent = '';
        isFollowing = false;
      }
    } catch (error) {
      console.error('Error checking follow status:', error);
    }
  }

  async function toggleFollow() {
    if (!hexpubkey || followLoading) return;
    // Resuming after sign-in only ever follows: the account may already
    // follow this cook, and a toggle would unfollow them.
    const resuming = !isSignedIn();
    if (!(await requireAuth({ kind: 'follow', reason: 'Sign in to follow' }))) return;
    if (!$userPublickey || followLoading || $userPublickey === hexpubkey) return;

    followLoading = true;

    try {
      // Safe edit ($lib/followUpdate): reads the latest list from the
      // reader's relays and refuses (nothing published) on a bad read.
      const follows = await updateFollows(
        $ndk,
        $userPublickey,
        isFollowing && !resuming ? { remove: [hexpubkey] } : { add: [hexpubkey] }
      );
      currentFollowTags = [...follows].map((pk) => ['p', pk]);
      isFollowing = follows.has(hexpubkey);
    } catch (error) {
      console.error('Error toggling follow:', error);
      showToast('error', followErrorMessage(error));
    } finally {
      followLoading = false;
    }
  }

  /**
   * Is this profile muted? From the reader's merged mute list (the device's
   * local mutes plus the NIP-51 list, $lib/muteListStore). This used to
   * fetch kind 10000 itself and write its public p-tags over
   * localStorage.mutedUsers on every profile visit — every local-only mute
   * was lost, and private (encrypted) NIP-51 mutes were never seen.
   */
  async function checkMuteStatus() {
    if (!$userPublickey || !hexpubkey) return;
    try {
      await muteListStore.load();
      mutedUsers = [...$mutedPubkeys];
      isMuted = $mutedPubkeys.has(hexpubkey);
    } catch (error) {
      console.error('Error checking mute status:', error);
    }
  }

  async function toggleMute() {
    if (!$userPublickey || !hexpubkey || muteLoading) return;

    const next = !isMuted;
    muteLoading = true;

    try {
      // Edits the latest relay copy; keeps every other entry (see $lib/muteToggle).
      // The mute store updates inside the call, so the profile hides immediately.
      await setPubkeyMuted($userPublickey, hexpubkey, next);

      // Update local state
      mutedUsers = next
        ? [...new Set([...mutedUsers, hexpubkey])]
        : mutedUsers.filter((pk) => pk !== hexpubkey);
      isMuted = next;
    } catch (error) {
      console.error('Error toggling mute:', error);
      // The mute applied locally; only the relay sync failed.
      showToast(
        'error',
        next
          ? 'Muted here — syncing to your relays failed.'
          : 'Unmuted here — syncing to your relays failed.'
      );
    } finally {
      muteLoading = false;
    }
  }

  async function loadMoreRecipes() {
    if (loadingMoreRecipes || !hasMoreRecipes || !hexpubkey || !oldestRecipeTime) return;

    loadingMoreRecipes = true;

    try {
      const filter: NDKFilter = {
        authors: [hexpubkey],
        limit: 20,
        kinds: [30023],
        '#t': RECIPE_TAGS,
        until: oldestRecipeTime - 1
      };

      // Explicit pool relay set: with the outbox model on, an `authors` REQ is routed only to
      // the author's NIP-65 relays, not where this app publishes. See buildPoolRelaySet in $lib/eventFetch.ts.
      const subscription = $ndk.subscribe(filter, undefined, buildPoolRelaySet($ndk));
      const newRecipes: NDKEvent[] = [];

      await new Promise<void>((resolve) => {
        let resolved = false;

        subscription.on('event', (ev: NDKEvent) => {
          if (isDeletedEvent(ev)) return;
          if (validateMarkdownTemplate(ev.content) != null) {
            newRecipes.push(ev);
          }
        });

        subscription.on('eose', () => {
          if (!resolved) {
            resolved = true;
            subscription.stop();

            if (newRecipes.length > 0) {
              // Filter out duplicates
              const existingIds = new Set(events.map((e) => e.id));
              const uniqueNewRecipes = newRecipes.filter((r) => !existingIds.has(r.id));

              // Add new recipes and sort by created_at
              events = [...events, ...uniqueNewRecipes].sort(
                (a, b) => (b.created_at || 0) - (a.created_at || 0)
              );

              // Update oldest time from the actual oldest event
              const oldestEvent = events[events.length - 1];
              if (oldestEvent?.created_at) {
                oldestRecipeTime = oldestEvent.created_at;
              }
              hasMoreRecipes = uniqueNewRecipes.length >= 20;
            } else {
              hasMoreRecipes = false;
            }

            resolve();
          }
        });

        // Timeout after 5 seconds
        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            if (newRecipes.length > 0) {
              // Filter out duplicates
              const existingIds = new Set(events.map((e) => e.id));
              const uniqueNewRecipes = newRecipes.filter((r) => !existingIds.has(r.id));

              // Add new recipes and sort by created_at
              events = [...events, ...uniqueNewRecipes].sort(
                (a, b) => (b.created_at || 0) - (a.created_at || 0)
              );

              // Update oldest time from the actual oldest event
              const oldestEvent = events[events.length - 1];
              if (oldestEvent?.created_at) {
                oldestRecipeTime = oldestEvent.created_at;
              }
              hasMoreRecipes = uniqueNewRecipes.length >= 20;
            } else {
              hasMoreRecipes = false;
            }
            resolve();
          }
        }, 5000);
      });
    } catch (error) {
      console.error('Error loading more recipes:', error);
    } finally {
      loadingMoreRecipes = false;
    }
  }

  // Helper functions for reads/articles formatting
  const IMAGE_URL_REGEX = /(https?:\/\/[^\s]+\.(jpg|jpeg|png|gif|webp|avif|svg)(\?[^\s]*)?)/gi;

  function extractArticleImage(event: NDKEvent): string | null {
    const content = event.content || '';

    // Check for featured image tag
    const imageTag = event.tags.find((t) => t[0] === 'image' || t[0] === 'picture');
    if (imageTag && imageTag[1]) {
      return imageTag[1];
    }

    // Extract first image URL from content
    const imageMatches = content.match(IMAGE_URL_REGEX);
    if (imageMatches && imageMatches.length > 0) {
      return imageMatches[0];
    }

    return null;
  }

  function calculateReadTime(content: string): number {
    const text = content
      .replace(/#+\s+/g, '')
      .replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1')
      .replace(/!\[([^\]]*)\]\([^\)]+\)/g, '')
      .replace(/`[^`]+`/g, '')
      .replace(/\*\*([^\*]+)\*\*/g, '$1')
      .replace(/\*([^\*]+)\*/g, '$1')
      .trim();

    const words = text.split(/\s+/).filter((word) => word.length > 0);
    const minutes = Math.ceil(words.length / 200);
    return Math.max(1, minutes);
  }

  function cleanArticlePreview(content: string): string {
    // JSON long-form content (venue listings) previews its description, not the JSON
    let cleaned = readableLongformText(content);
    cleaned = cleaned.replace(/https?:\/\/[^\s]+/g, '');
    cleaned = cleaned.replace(/!\[([^\]]*)\]\([^\)]+\)/g, '');
    cleaned = cleaned.replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1');
    cleaned = cleaned.replace(/^#+\s+/gm, '');
    cleaned = cleaned.replace(/\*\*([^\*]+)\*\*/g, '$1');
    cleaned = cleaned.replace(/\*([^\*]+)\*/g, '$1');
    cleaned = cleaned.replace(/`[^`]+`/g, '');

    const lines = cleaned.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length > 0) {
      const preview = lines[0].trim();
      return preview.length > 150 ? preview.substring(0, 150).trim() + '...' : preview;
    }

    return cleaned.trim().substring(0, 150);
  }

  function isDeletedEvent(ev: NDKEvent): boolean {
    return ev.tags.some((t) => t[0] === 'deleted') || !ev.content || ev.content.trim() === '';
  }

  function getArticleUrl(event: NDKEvent): string {
    if (event.kind === 30023) {
      const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
      if (dTag && event.pubkey) {
        try {
          const naddr = nip19.naddrEncode({
            identifier: dTag,
            kind: 30023,
            pubkey: event.pubkey
          });
          return `/reads/${naddr}`;
        } catch (e) {
          console.warn('Failed to encode naddr:', e);
        }
      }
    }
    return '#';
  }

  function getArticleTitle(event: NDKEvent): string {
    const titleTag = event.tags.find((t) => t[0] === 'title');
    if (titleTag && titleTag[1]) {
      return titleTag[1];
    }

    const content = event.content || '';
    const lines = content.split('\n').filter((line) => line.trim());
    if (lines.length > 0) {
      const firstLine = lines[0].trim();
      if (firstLine.startsWith('# ')) {
        return firstLine.substring(2).trim();
      }
      if (firstLine.length < 100) {
        return firstLine;
      }
    }

    return 'Untitled Article';
  }

  function getArticleTags(event: NDKEvent): string[] {
    return event.tags
      .filter((t) => t[0] === 't' && t[1])
      .map((t) => t[1])
      .slice(0, 3); // Limit to 3 tags for display
  }

  function formatReadsArticles(events: NDKEvent[]) {
    return events.map((event) => ({
      event,
      imageUrl: extractArticleImage(event),
      title: getArticleTitle(event),
      preview: cleanArticlePreview(event.content || ''),
      readTime: calculateReadTime(event.content || ''),
      tags: getArticleTags(event),
      articleUrl: getArticleUrl(event)
    }));
  }

  // Jump from an empty posts feed to the author's longform (the feed
  // component probes for kind-30023 content and offers the jump).
  function goToReads() {
    setTab('reads');
  }

  // Load user's longform articles (reads)
  async function loadReads() {
    if (!hexpubkey || readsLoaded) return;
    try {
      const filter: NDKFilter = {
        authors: [hexpubkey],
        kinds: [30023],
        limit: 20
      };

      // Explicit pool relay set: with the outbox model on, an `authors` REQ is routed only to
      // the author's NIP-65 relays, not where this app publishes. See buildPoolRelaySet in $lib/eventFetch.ts.
      const subscription = $ndk.subscribe(filter, undefined, buildPoolRelaySet($ndk));
      const fetchedEvents: NDKEvent[] = [];
      const seenIds = new Set<string>();

      await new Promise<void>((resolve) => {
        let resolved = false;

        subscription.on('event', (ev: NDKEvent) => {
          if (seenIds.has(ev.id)) return;
          seenIds.add(ev.id);

          if (isDeletedEvent(ev)) return;

          // Exclude recipes (events with recipe tags)
          const hasRecipeTag = ev.tags.some(
            (tag) => tag[0] === 't' && RECIPE_TAGS.includes(tag[1]?.toLowerCase() || '')
          );
          if (hasRecipeTag) return;

          // Exclude events that match recipe format
          const recipeValidation = validateMarkdownTemplate(ev.content);
          if (typeof recipeValidation !== 'string') return;

          if (isBlockedFromReads(ev)) return;

          fetchedEvents.push(ev);
        });

        subscription.on('eose', () => {
          if (!resolved) {
            resolved = true;
            subscription.stop();

            readsEvents = fetchedEvents.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            readsLoaded = true;

            if (readsEvents.length > 0) {
              const oldestEvent = readsEvents[readsEvents.length - 1];
              if (oldestEvent?.created_at) {
                oldestReadsTime = oldestEvent.created_at;
              }
            }
            hasMoreReads = fetchedEvents.length >= 20;
            resolve();
          }
        });

        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            readsEvents = fetchedEvents.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            readsLoaded = true;
            hasMoreReads = fetchedEvents.length >= 20;
            resolve();
          }
        }, 10000);
      });
    } catch (error) {
      console.error('Error loading reads:', error);
      readsLoaded = true;
    }
  }

  async function loadMoreReads() {
    if (loadingMoreReads || !hasMoreReads || !hexpubkey || !oldestReadsTime) return;

    loadingMoreReads = true;

    try {
      const filter: NDKFilter = {
        authors: [hexpubkey],
        kinds: [30023],
        limit: 20,
        until: oldestReadsTime - 1
      };

      // Explicit pool relay set: with the outbox model on, an `authors` REQ is routed only to
      // the author's NIP-65 relays, not where this app publishes. See buildPoolRelaySet in $lib/eventFetch.ts.
      const subscription = $ndk.subscribe(filter, undefined, buildPoolRelaySet($ndk));
      const newReads: NDKEvent[] = [];
      const existingIds = new Set(readsEvents.map((e) => e.id));

      await new Promise<void>((resolve) => {
        let resolved = false;

        subscription.on('event', (ev: NDKEvent) => {
          if (existingIds.has(ev.id)) return;

          if (isDeletedEvent(ev)) return;

          // Exclude recipes
          const hasRecipeTag = ev.tags.some(
            (tag) => tag[0] === 't' && RECIPE_TAGS.includes(tag[1]?.toLowerCase() || '')
          );
          if (hasRecipeTag) return;

          const recipeValidation = validateMarkdownTemplate(ev.content);
          if (typeof recipeValidation !== 'string') return;

          if (isBlockedFromReads(ev)) return;

          newReads.push(ev);
        });

        subscription.on('eose', () => {
          if (!resolved) {
            resolved = true;
            subscription.stop();

            if (newReads.length > 0) {
              readsEvents = [...readsEvents, ...newReads].sort(
                (a, b) => (b.created_at || 0) - (a.created_at || 0)
              );

              const oldestEvent = readsEvents[readsEvents.length - 1];
              if (oldestEvent?.created_at) {
                oldestReadsTime = oldestEvent.created_at;
              }
              hasMoreReads = newReads.length >= 20;
            } else {
              hasMoreReads = false;
            }
            resolve();
          }
        });

        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            if (newReads.length > 0) {
              readsEvents = [...readsEvents, ...newReads].sort(
                (a, b) => (b.created_at || 0) - (a.created_at || 0)
              );
              hasMoreReads = newReads.length >= 20;
            } else {
              hasMoreReads = false;
            }
            resolve();
          }
        }, 5000);
      });
    } catch (error) {
      console.error('Error loading more reads:', error);
    } finally {
      loadingMoreReads = false;
    }
  }

  // Load reads when switching to reads tab
  $: if (activeTab === 'reads' && hexpubkey && !readsLoaded) {
    loadReads();
  }

  // ── Media tab ──────────────────────────────────────────────────
  const IMAGE_EXTENSIONS = /\.(jpg|jpeg|png|gif|webp|svg|avif)(\?.*)?$/i;
  const VIDEO_EXTENSIONS = /\.(mp4|webm|mov)(\?.*)?$/i;
  const URL_REGEX = /https?:\/\/[^\s<)"\]]+/g;

  function isMediaImageUrl(url: string): boolean {
    try {
      const u = new URL(url);
      if (IMAGE_EXTENSIONS.test(u.pathname)) return true;
      if (u.hostname.includes('image.nostr.build')) return true;
      if (u.hostname.includes('nostr.build') && u.pathname.includes('/i/')) return true;
      if (u.hostname.includes('imgur.com')) return true;
      if (u.hostname.includes('primal.b-cdn.net')) return true;
      if (u.hostname.includes('i.ibb.co')) return true;
      if (u.hostname.includes('void.cat')) return true;
      return false;
    } catch {
      return false;
    }
  }

  function isMediaVideoUrl(url: string): boolean {
    try {
      return VIDEO_EXTENSIONS.test(new URL(url).pathname);
    } catch {
      return false;
    }
  }

  function extractMediaFromEvent(event: NDKEvent): MediaItem[] {
    const items: MediaItem[] = [];
    const seen = new Set<string>();

    // Check imeta tags first (NIP-92) — alt rides along for screen readers
    for (const tag of event.tags) {
      if (tag[0] === 'imeta') {
        let url: string | undefined;
        let alt: string | undefined;
        for (const part of tag.slice(1)) {
          // alt goes through the shared normalizer, not a bare trim: trim
          // only touches the ends, so a third-party imeta with a runaway
          // newline run inside it would reach the lightbox uncapped.
          if (part.startsWith('url ')) url = part.substring(4).trim();
          else if (part.startsWith('alt ')) alt = normalizeAltBreaks(part.substring(4));
        }
        if (url && !seen.has(url)) {
          seen.add(url);
          items.push({ event, url, type: isMediaVideoUrl(url) ? 'video' : 'image', alt });
        }
      }
    }

    // Check image tags
    for (const tag of event.tags) {
      if (tag[0] === 'image' && tag[1] && !seen.has(tag[1])) {
        seen.add(tag[1]);
        items.push({ event, url: tag[1], type: 'image' });
      }
    }

    // Parse content for media URLs
    const urls = event.content?.match(URL_REGEX) || [];
    for (const url of urls) {
      const clean = url.replace(/[.,;:!?)]+$/, ''); // Strip trailing punctuation
      if (seen.has(clean)) continue;
      if (isMediaImageUrl(clean)) {
        seen.add(clean);
        items.push({ event, url: clean, type: 'image' });
      } else if (isMediaVideoUrl(clean)) {
        seen.add(clean);
        items.push({ event, url: clean, type: 'video' });
      }
    }

    return items;
  }

  async function loadMedia() {
    if (!hexpubkey || mediaLoaded) return;

    try {
      const filter: NDKFilter = {
        authors: [hexpubkey],
        kinds: [1],
        limit: 100
      };

      const subscription = $ndk.subscribe(filter);
      const fetchedItems: MediaItem[] = [];
      const seenEventIds = new Set<string>();
      let latestOldest: number | null = null;

      await new Promise<void>((resolve) => {
        let resolved = false;

        subscription.on('event', (ev: NDKEvent) => {
          if (seenEventIds.has(ev.id)) return;
          seenEventIds.add(ev.id);

          const t = ev.created_at || 0;
          if (latestOldest === null || t < latestOldest) latestOldest = t;
          const items = extractMediaFromEvent(ev);
          if (items.length > 0) {
            fetchedItems.push(...items);
          }
        });

        subscription.on('eose', () => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            mediaItems = fetchedItems.sort(
              (a, b) => (b.event.created_at || 0) - (a.event.created_at || 0)
            );
            mediaLoaded = true;
            oldestMediaTime = latestOldest;
            hasMoreMedia = seenEventIds.size >= 100;
            resolve();
          }
        });

        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            mediaItems = fetchedItems.sort(
              (a, b) => (b.event.created_at || 0) - (a.event.created_at || 0)
            );
            mediaLoaded = true;
            oldestMediaTime = latestOldest;
            hasMoreMedia = seenEventIds.size >= 100;
            resolve();
          }
        }, 10000);
      });
    } catch (error) {
      console.error('Error loading media:', error);
      mediaLoaded = true;
    }
  }

  async function loadMoreMedia() {
    if (loadingMoreMedia || !hasMoreMedia || !hexpubkey || !oldestMediaTime) return;
    loadingMoreMedia = true;

    try {
      const filter: NDKFilter = {
        authors: [hexpubkey],
        kinds: [1],
        limit: 100,
        until: oldestMediaTime - 1
      };

      const subscription = $ndk.subscribe(filter);
      const newItems: MediaItem[] = [];
      const existingUrls = new Set(mediaItems.map((m) => m.url));
      let eventCount = 0;
      let latestOldest: number | null = null;

      await new Promise<void>((resolve) => {
        let resolved = false;

        subscription.on('event', (ev: NDKEvent) => {
          eventCount++;
          const items = extractMediaFromEvent(ev);
          for (const item of items) {
            if (!existingUrls.has(item.url)) {
              newItems.push(item);
              existingUrls.add(item.url);
            }
          }
          const t = ev.created_at || 0;
          if (latestOldest === null || t < latestOldest) latestOldest = t;
        });

        subscription.on('eose', () => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            if (newItems.length > 0) {
              mediaItems = [...mediaItems, ...newItems].sort(
                (a, b) => (b.event.created_at || 0) - (a.event.created_at || 0)
              );
              if (latestOldest !== null) oldestMediaTime = latestOldest;
              hasMoreMedia = eventCount >= 100;
            } else {
              hasMoreMedia = false;
            }
            resolve();
          }
        });

        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            subscription.stop();
            if (newItems.length > 0) {
              mediaItems = [...mediaItems, ...newItems].sort(
                (a, b) => (b.event.created_at || 0) - (a.event.created_at || 0)
              );
              if (latestOldest !== null) oldestMediaTime = latestOldest;
              hasMoreMedia = eventCount >= 100;
            } else {
              hasMoreMedia = false;
            }
            resolve();
          }
        }, 5000);
      });
    } catch (error) {
      console.error('Error loading more media:', error);
    } finally {
      loadingMoreMedia = false;
    }
  }

  function handleMediaImgError(e: Event) {
    const el = e.target as HTMLElement;
    const tile = el?.closest('.media-tile') as HTMLElement | null;
    if (tile) tile.style.display = 'none';
  }

  function getMediaEventUrl(event: NDKEvent): string {
    const nevent = nip19.neventEncode({ id: event.id, author: event.pubkey });
    return `/${nevent}`;
  }

  // Load media when switching to media tab
  $: if (activeTab === 'media' && hexpubkey && !mediaLoaded) {
    loadMedia();
  }

  // Load following list when switching to following tab
  $: if (activeTab === 'following' && hexpubkey && !followingLoaded && !followingLoading) {
    loadFollowing();
  }

  /** Fetch NDK events with a timeout that resolves to an empty set (no unhandled rejections) */
  function fetchEventsWithTimeout(filter: NDKFilter, timeoutMs = 8000): Promise<Set<NDKEvent>> {
    return new Promise<Set<NDKEvent>>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Set<NDKEvent>()), timeoutMs);
      $ndk
        .fetchEvents(filter)
        .then((result: Set<NDKEvent>) => {
          clearTimeout(timer);
          resolve(result);
        })
        .catch((error: unknown) => {
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  async function fetchFollowingPage(pubkeys: string[]): Promise<FollowingProfile[]> {
    const profiles: FollowingProfile[] = [];
    const resolvedPubkeys = new Set<string>();
    const batchSize = 100;

    for (let i = 0; i < pubkeys.length; i += batchSize) {
      const batch = pubkeys.slice(i, i + batchSize);
      try {
        const profileEvents = await fetchEventsWithTimeout({ kinds: [0], authors: batch }, 8000);
        for (const event of profileEvents) {
          try {
            const profileData = JSON.parse(event.content);
            resolvedPubkeys.add(event.pubkey);
            profiles.push({
              pubkey: event.pubkey,
              npub: nip19.npubEncode(event.pubkey),
              name:
                profileData.display_name ||
                profileData.name ||
                nip19.npubEncode(event.pubkey).slice(0, 12) + '...',
              picture: profileData.picture,
              nip05: profileData.nip05,
              about: profileData.about
            });
          } catch {
            resolvedPubkeys.add(event.pubkey);
            profiles.push({
              pubkey: event.pubkey,
              npub: nip19.npubEncode(event.pubkey),
              name: nip19.npubEncode(event.pubkey).slice(0, 12) + '...'
            });
          }
        }
      } catch {
        console.debug('[Following] Profile batch failed, continuing with what we have');
      }
    }

    // Placeholders for pubkeys with no kind:0
    for (const pk of pubkeys) {
      if (!resolvedPubkeys.has(pk)) {
        profiles.push({
          pubkey: pk,
          npub: nip19.npubEncode(pk),
          name: nip19.npubEncode(pk).slice(0, 12) + '...'
        });
      }
    }

    // Resolved names first, truncated npubs last
    profiles.sort((a, b) => {
      const aIsNpub = a.name.startsWith('npub1');
      const bIsNpub = b.name.startsWith('npub1');
      if (aIsNpub && !bIsNpub) return 1;
      if (!aIsNpub && bIsNpub) return -1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });

    return profiles;
  }

  async function loadMoreFollowing() {
    if (followingLoadingMore || followingPageOffset >= followingAllPubkeys.length) return;
    const requestedPubkey = hexpubkey;
    followingLoadingMore = true;
    try {
      const nextSlice = followingAllPubkeys.slice(
        followingPageOffset,
        followingPageOffset + FOLLOWING_PAGE_SIZE
      );
      const nextPage = await fetchFollowingPage(nextSlice);
      if (hexpubkey !== requestedPubkey) return;
      const combined = [...followingProfiles, ...nextPage];
      combined.sort((a, b) => {
        const aIsNpub = a.name.startsWith('npub1');
        const bIsNpub = b.name.startsWith('npub1');
        if (aIsNpub && !bIsNpub) return 1;
        if (!aIsNpub && bIsNpub) return -1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });
      followingProfiles = combined;
      followingPageOffset = Math.min(
        followingPageOffset + FOLLOWING_PAGE_SIZE,
        followingAllPubkeys.length
      );
    } finally {
      followingLoadingMore = false;
    }
  }

  async function loadFollowing() {
    if (!hexpubkey || followingLoading) return;

    const requestedPubkey = hexpubkey;
    followingLoading = true;

    try {
      // Step 1: Get the followed pubkeys — try Primal first (fast), fall back to NDK
      let followPubkeys: string[] = [];
      let fetchSucceeded = false;

      const primal = getPrimalCache();
      if (primal) {
        try {
          followPubkeys = await primal.fetchContactList(requestedPubkey, 5000);
          fetchSucceeded = true;
        } catch (e) {
          console.debug('[Following] Primal contact list failed, trying NDK:', e);
        }
      }

      if (followPubkeys.length === 0) {
        // NDK fallback — use a longer timeout for large contact lists
        try {
          const contactEvents = await fetchEventsWithTimeout(
            { authors: [requestedPubkey], kinds: [3], limit: 1 },
            20000
          );
          const contactList = Array.from(contactEvents)[0];
          if (contactList) {
            followPubkeys = contactList.tags.filter((t) => t[0] === 'p' && t[1]).map((t) => t[1]);
            fetchSucceeded = true;
          } else if (!fetchSucceeded) {
            // Neither source returned data — may be a network/relay issue
            console.warn('[Following] Could not fetch contact list from Primal or NDK');
          }
        } catch (e) {
          console.debug('[Following] NDK contact list also failed:', e);
        }
      }

      // Bail if user navigated away
      if (hexpubkey !== requestedPubkey) return;

      followingCount = followPubkeys.length;

      if (followPubkeys.length === 0) {
        followingProfiles = [];
        // Only mark as a confirmed "no follows" if fetch actually succeeded
        followingFetchFailed = !fetchSucceeded;
        followingLoaded = true;
        followingLoading = false;
        return;
      }

      // Step 2: Store all pubkeys and load first page of profiles
      followingAllPubkeys = followPubkeys;

      // Bail if user navigated away
      if (hexpubkey !== requestedPubkey) return;

      const firstPage = await fetchFollowingPage(followPubkeys.slice(0, FOLLOWING_PAGE_SIZE));

      if (hexpubkey !== requestedPubkey) return;

      followingProfiles = firstPage;
      followingPageOffset = Math.min(FOLLOWING_PAGE_SIZE, followPubkeys.length);
      followingLoaded = true;
    } catch (error) {
      console.error('Error loading following list:', error);
      if (hexpubkey === requestedPubkey) {
        followingLoaded = true;
      }
    } finally {
      if (hexpubkey === requestedPubkey) {
        followingLoading = false;
      }
    }
  }

  let qrModal = false;
  let npubCopied = false;
  let npubToast = false;

  function qrModalCleanup() {
    qrModal = false;
    npubCopied = false;
  }

  async function handleZapClick() {
    if (!user) return;

    if (canOneTapZap()) {
      isZapping = true;
      const result = await sendOneTapZap(user);
      isZapping = false;
      if (!result.success) {
        // Fallback to modal on failure
        zapModal = true;
      }
    } else {
      zapModal = true;
    }
  }

  async function copyNpub() {
    if (user?.npub) {
      await navigator.clipboard.writeText(user.npub);
      npubCopied = true;
      npubToast = true;
      setTimeout(() => {
        npubCopied = false;
      }, 2000);
      setTimeout(() => {
        npubToast = false;
      }, 2000);
    }
  }

  $: profileTitleBase = profile
    ? profile.name || (user ? user.npub.slice(0, 10) + '...' : 'Unknown User')
    : 'Unknown User';

  // OG meta derived entirely from client-side NDK profile data once loaded,
  // with static defaults before load. No server load — see <svelte:head>.
  $: og_meta = {
    title: loaded ? `${profileTitleBase} - zap.cooking` : 'User Profile - zap.cooking',
    description: loaded
      ? profile?.about
        ? profile.about.slice(0, 155)
        : "View this user's recipes on zap.cooking"
      : 'A user on zap.cooking - Food is Open Source',
    image: loaded
      ? profile?.picture || 'https://zap.cooking/social-share.png'
      : 'https://zap.cooking/social-share.png'
  };

  // Setup IntersectionObserver for infinite scroll
  function setupObservers() {
    // Clean up existing observers
    if (recipeObserver) {
      recipeObserver.disconnect();
      recipeObserver = null;
    }
    if (postsObserver) {
      postsObserver.disconnect();
      postsObserver = null;
    }
    if (repliesObserver) {
      repliesObserver.disconnect();
      repliesObserver = null;
    }
    if (readsObserver) {
      readsObserver.disconnect();
      readsObserver = null;
    }

    // Observer for recipes tab
    if (recipeSentinel && activeTab === 'recipes') {
      recipeObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries[0].isIntersecting &&
            activeTab === 'recipes' &&
            hasMoreRecipes &&
            !loadingMoreRecipes
          ) {
            loadMoreRecipes();
          }
        },
        { rootMargin: '200px' }
      );
      recipeObserver.observe(recipeSentinel);
    }

    // Observer for posts tab
    if (postsSentinel && activeTab === 'posts') {
      postsObserver = new IntersectionObserver(
        (entries) => {
          if (entries[0].isIntersecting && activeTab === 'posts' && foodstrFeedComponent) {
            // Trigger loadMore on FoodstrFeedOptimized component
            if (
              foodstrFeedComponent &&
              typeof (foodstrFeedComponent as any).loadMore === 'function'
            ) {
              (foodstrFeedComponent as any).loadMore();
            }
          }
        },
        { rootMargin: '200px' }
      );
      postsObserver.observe(postsSentinel);
    }

    // Observer for replies tab
    if (repliesSentinel && activeTab === 'replies') {
      repliesObserver = new IntersectionObserver(
        (entries) => {
          if (entries[0].isIntersecting && activeTab === 'replies' && foodstrRepliesFeedComponent) {
            if (
              foodstrRepliesFeedComponent &&
              typeof (foodstrRepliesFeedComponent as any).loadMore === 'function'
            ) {
              (foodstrRepliesFeedComponent as any).loadMore();
            }
          }
        },
        { rootMargin: '200px' }
      );
      repliesObserver.observe(repliesSentinel);
    }

    // Observer for reads tab
    if (readsSentinel && activeTab === 'reads') {
      readsObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries[0].isIntersecting &&
            activeTab === 'reads' &&
            hasMoreReads &&
            !loadingMoreReads
          ) {
            loadMoreReads();
          }
        },
        { rootMargin: '200px' }
      );
      readsObserver.observe(readsSentinel);
    }

    // Observer for media tab
    if (mediaObserver) {
      mediaObserver.disconnect();
      mediaObserver = null;
    }
    if (mediaSentinel && activeTab === 'media') {
      mediaObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries[0].isIntersecting &&
            activeTab === 'media' &&
            hasMoreMedia &&
            !loadingMoreMedia
          ) {
            loadMoreMedia();
          }
        },
        { rootMargin: '200px' }
      );
      mediaObserver.observe(mediaSentinel);
    }
  }

  // Reactive statement to setup observers when tab or sentinels change
  $: if (recipeSentinel || postsSentinel || repliesSentinel || readsSentinel || mediaSentinel) {
    // Use setTimeout to ensure DOM is ready
    setTimeout(() => {
      setupObservers();
    }, 100);
  }

  onDestroy(() => {
    if (recipeObserver) {
      recipeObserver.disconnect();
      recipeObserver = null;
    }
    if (postsObserver) {
      postsObserver.disconnect();
      postsObserver = null;
    }
    if (repliesObserver) {
      repliesObserver.disconnect();
      repliesObserver = null;
    }
    if (readsObserver) {
      readsObserver.disconnect();
      readsObserver = null;
    }
    if (mediaObserver) {
      mediaObserver.disconnect();
      mediaObserver = null;
    }
  });
</script>

<svelte:head>
  <title>{og_meta.title}</title>
  <meta name="description" content={og_meta.description} />

  <meta property="og:url" content={`https://zap.cooking/user/${$page.params.slug}`} />
  <meta property="og:type" content="profile" />
  <meta property="og:title" content={og_meta.title} />
  <meta property="og:description" content={og_meta.description} />
  <meta property="og:image" content={String(og_meta.image)} />

  <meta name="twitter:card" content="summary" />
  <meta property="twitter:domain" content="zap.cooking" />
  <meta property="twitter:url" content={`https://zap.cooking/user/${$page.params.slug}`} />
  <meta name="twitter:title" content={og_meta.title} />
  <meta name="twitter:description" content={og_meta.description} />
  <meta name="twitter:image" content={String(og_meta.image)} />
</svelte:head>

{#if user}
  <ZapModal bind:open={zapModal} event={user} />
{/if}

<!-- Follow List Recovery Modal -->
{#if hexpubkey}
  <LazarusRecoveryModal bind:open={followRecoveryModal} initialKind={3} />
{/if}

<!-- Profile Edit Modal -->
<ProfileEditModal
  bind:open={profileEditModal}
  {profile}
  onProfileUpdated={() => {
    // Refresh profile data and update avatar
    avatarRefreshKey++;
    loadData(true);
  }}
/>

<!-- The same sheet avatar clicks open everywhere else in the app; the
     way through to the full profile is left off here, since this is it. -->
<ProfileSheet
  open={qrModal}
  pubkey={hexpubkey || ''}
  refreshKey={avatarRefreshKey}
  on:close={qrModalCleanup}
/>

<div class="max-w-4xl w-full px-4">
  <!-- Profile Banner. Below xl (no sidebar) it's full-bleed and flush under
       the top bar with square corners. At xl it's a contained, fixed-size
       rounded card constrained to the content column — never wider than the
       top bar — with a gap below the header. The outer wrapper stays the
       container width so the overlapping avatar aligns with the name/content
       below it (left edge), regardless of the banner's bleed. -->
  <div class="relative mb-4 xl:mt-4">
    <div
      class="banner-fullbleed h-32 sm:h-40 overflow-hidden rounded-none xl:rounded-2xl"
      style="background: {profile?.banner
        ? 'transparent'
        : 'linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary-hover) 100%)'}"
    >
      {#if profile?.banner}
        <img src={profile.banner} alt="Profile banner" class="w-full h-full object-cover" />
      {/if}
    </div>

    <!-- Avatar overlapping banner; left edge aligns with the name/content. -->
    <div class="absolute -bottom-10 left-4">
      <button
        class="hover:opacity-90 transition-opacity flex-shrink-0 rounded-full ring-4 ring-[var(--color-bg-primary)]"
        on:click={() => (qrModal = true)}
        title="View profile details"
      >
        {#key `${hexpubkey}-${avatarRefreshKey}`}
          <LiveAvatar
            className="cursor-pointer"
            pubkey={hexpubkey || ''}
            size={80}
            src={$userPublickey === hexpubkey ? $userProfilePictureOverride : null}
            linked={false}
            dot={false}
          />
        {/key}
      </button>
      {#if hexpubkey}
        <!-- The way into the stream: a tappable LIVE pill on the avatar. It is
             a sibling of the QR button, not inside it — nested interactive
             controls made one tap fire both. -->
        <div class="absolute -bottom-3 left-1/2 z-10 -translate-x-1/2">
          <LiveBadge pubkey={hexpubkey} size="lg" />
        </div>
      {/if}
    </div>
  </div>

  <!-- Profile Header. Name/bio align to the container's left edge (under
       the avatar) so they share the same margin as the stats, tabs and
       note body text below. pt-12 clears the avatar's overhang. -->
  <div class="flex items-start pb-5 pt-12">
    <!-- Profile Info -->
    <div class="flex-1 min-w-0 flex flex-col gap-2">
      <!-- Name row. On mobile the action buttons drop to their own row
           below the name so a long username never competes with them;
           sm and up they sit on the right of the name as before. -->
      <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div class="flex items-center gap-3 min-w-0 flex-1">
          <!-- min-w-0 down the chain: without it the button's automatic
               minimum size keeps it at the name's full width, and a long
               name runs under the action buttons instead of ellipsing.
               The ellipsis has to sit on the text span itself — `truncate`
               on the flex h1 never reaches its children. -->
          <button
            class="min-w-0 hover:opacity-80 transition-opacity"
            on:click={() => (qrModal = true)}
          >
            <h1 class="text-xl font-bold flex items-center gap-1.5 min-w-0">
              <span class="truncate"
                ><CustomName pubkey={hexpubkey || ''} interactive={false} /></span
              >
              <MembershipBeltBadge pubkey={hexpubkey || ''} size={20} />
            </h1>
          </button>
          {#if hexpubkey}
            <!-- The linked LIVE badge stays OUTSIDE the QR button: nested
                 interactive controls made clicking LIVE also fire the
                 parent's QR handler. -->
            <div class="flex items-center">
              <LiveBadge pubkey={hexpubkey} />
            </div>
          {/if}
          {#if user?.npub && hexpubkey === $userPublickey}
            <button
              on:click={copyNpub}
              class="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition-colors cursor-pointer flex-shrink-0 bg-input hover:bg-accent-gray"
              style="color: var(--color-caption);"
              title="Click to copy npub"
            >
              <span class="font-mono">{user.npub.slice(0, 8)}...{user.npub.slice(-4)}</span>
              {#if npubCopied}
                <CheckIcon size={12} weight="bold" class="text-green-500" />
              {:else}
                <CopyIcon size={12} />
              {/if}
            </button>
          {/if}
        </div>

        <!-- Action Buttons (right-aligned; own row on mobile) -->
        <div class="flex items-center gap-2 flex-shrink-0 self-end sm:self-auto">
          {#if hexpubkey === $userPublickey}
            <button
              on:click={() => (profileEditModal = true)}
              class="h-9 w-9 p-2 rounded-full transition-colors bg-input hover:bg-accent-gray flex items-center justify-center"
              style="color: var(--color-text-primary)"
              aria-label="Edit profile"
            >
              <PencilSimpleIcon size={20} weight="bold" />
            </button>
          {:else}
            <!-- Zap button (hidden for muted users) -->
            {#if (profile?.lud16 || profile?.lud06) && hexpubkey && !$mutedPubkeys.has(hexpubkey)}
              <button
                class="h-9 w-9 p-2 bg-action hover:bg-action-hover rounded-full transition-colors disabled:opacity-50 flex items-center justify-center"
                on:click={handleZapClick}
                disabled={isZapping}
                aria-label="Zap user"
              >
                <LightningIcon size={20} weight="fill" class="text-white" />
              </button>
            {/if}

            {#if $userPublickey}
              <!-- DM button -->
              <a
                href="/messages?pubkey={hexpubkey}"
                class="h-9 w-9 p-2 rounded-full transition-colors bg-input hover:bg-accent-gray flex items-center justify-center"
                style="color: var(--color-text-primary)"
                aria-label="Send message"
              >
                <ChatCircleIcon size={20} weight="bold" />
              </a>
            {/if}

            <button
              on:click={toggleFollow}
              disabled={followLoading}
              class="h-9 w-9 p-2 rounded-full transition-colors disabled:opacity-50 flex items-center justify-center {isFollowing
                ? 'bg-input hover:bg-accent-gray'
                : 'bg-action hover:bg-action-hover text-on-action'}"
              style={isFollowing ? 'color: var(--color-text-primary)' : ''}
              aria-label={isFollowing ? 'Unfollow' : 'Follow'}
            >
              {#if followLoading}
                <SpinnerIcon size={20} class="animate-spin" />
              {:else if isFollowing}
                <CheckIcon size={20} weight="bold" />
              {:else}
                <UserPlusIcon size={20} weight="bold" class="text-white" />
              {/if}
            </button>

            {#if $userPublickey}
              {#if hexpubkey && $mutedPubkeys.has(hexpubkey)}
                <div
                  class="h-9 w-9 p-2 rounded-full bg-input flex items-center justify-center"
                  style="color: var(--color-text-primary)"
                  title="User is muted"
                >
                  <SpeakerSimpleSlashIcon size={20} weight="bold" class="opacity-70" />
                </div>
              {/if}
            {/if}

            <button
              on:click={() => (qrModal = true)}
              class="h-9 w-9 p-2 rounded-full bg-input hover:bg-accent-gray transition-colors flex items-center justify-center"
              style="color: var(--color-text-primary)"
              aria-label="More options"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M5 12h.01M12 12h.01M19 12h.01M6 12a1 1 0 11-2 0 1 1 0 012 0zm7 0a1 1 0 11-2 0 1 1 0 012 0zm7 0a1 1 0 11-2 0 1 1 0 012 0z"
                />
              </svg>
            </button>
          {/if}
        </div>
      </div>

      <!-- Bio -->
      {#if profile?.about}
        {@const bioText = profile.about.trim()}
        {@const needsTruncation = bioText.length > 400}

        <div class="max-w-2xl">
          <p
            class="text-sm text-caption leading-relaxed"
            class:line-clamp-4={!bioExpanded && needsTruncation}
          >
            <ParsedBio text={bioText} />
          </p>
          {#if needsTruncation}
            <button
              on:click={() => (bioExpanded = !bioExpanded)}
              class="text-xs text-primary hover:text-[var(--color-text-primary)] transition-colors mt-1"
            >
              {bioExpanded ? 'Show less' : 'Read more'}
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  {#if kitchenPath}
    <a
      href={kitchenPath}
      class="mb-4 inline-flex min-h-11 items-center rounded-full bg-input px-5 font-semibold hover:bg-accent-gray transition-colors"
      style="color: var(--color-text-primary)">Visit their kitchen page</a
    >
  {/if}

  <!-- Profile Stats -->
  {#if profileStats}
    <div class="flex flex-wrap items-center gap-x-5 gap-y-1.5 pb-3">
      <button
        on:click={() => setTab('following')}
        class="flex items-center gap-1.5 text-sm transition-colors hover:opacity-70"
        style="color: var(--color-text-secondary)"
      >
        <span class="font-semibold" style="color: var(--color-text-primary)"
          >{profileStats.follows_count.toLocaleString()}</span
        >
        <span>Following</span>
      </button>
      <button
        type="button"
        on:click={() => (followersModalOpen = true)}
        class="flex items-center gap-1.5 text-sm transition-colors hover:opacity-70 cursor-pointer"
        style="color: var(--color-text-secondary)"
      >
        <span class="font-semibold" style="color: var(--color-text-primary)"
          >{profileStats.followers_count.toLocaleString()}</span
        >
        <span>Followers</span>
      </button>
      {#if $userPublickey === hexpubkey}
        <button
          on:click={() => (followRecoveryModal = true)}
          class="flex items-center gap-1 text-xs transition-colors hover:opacity-80"
          style="color: var(--color-text-secondary)"
          title="If another client clobbered your follows, mutes, profile, or bookmarks, scan relay history to find and restore an older version"
        >
          <ArrowCounterClockwiseIcon size={13} />
          <span>Restore</span>
        </button>
      {/if}
    </div>
  {/if}

  <!-- Tabs -->
  <!-- Tabs. The "All posts / Only Food" toggle shares this row (posts and
       replies only) so no tab has content above it — otherwise switching
       to a tab without the toggle shifted every tab's content start. -->
  <div class="border-b mb-4" style="border-color: var(--color-input-border)">
    <div class="flex items-center justify-between gap-2">
      <div class="flex-1 min-w-0 overflow-x-auto scrollbar-hide">
        <div class="flex gap-1 min-w-max">
          <button
            on:click={() => setTab('recipes')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'recipes'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Recipes
            {#if activeTab === 'recipes'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          <button
            on:click={() => setTab('posts')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'posts'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Posts
            {#if activeTab === 'posts'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          <button
            on:click={() => setTab('replies')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'replies'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Replies
            {#if activeTab === 'replies'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          <button
            on:click={() => setTab('media')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'media'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Media
            {#if activeTab === 'media'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          <button
            on:click={() => setTab('reads')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'reads'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Reads
            {#if activeTab === 'reads'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          <button
            on:click={() => setTab('following')}
            class="px-4 py-2 text-sm font-medium transition-colors relative"
            style="color: {activeTab === 'following'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-secondary)'}"
          >
            Following
            {#if activeTab === 'following'}
              <span
                class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
              ></span>
            {/if}
          </button>
          {#if $userPublickey && $userPublickey === hexpubkey}
            <button
              on:click={() => setTab('muted')}
              class="px-4 py-2 text-sm font-medium transition-colors relative flex items-center gap-1"
              style="color: {activeTab === 'muted'
                ? 'var(--color-text-primary)'
                : 'var(--color-text-secondary)'}"
            >
              <SpeakerSimpleSlashIcon size={16} />
              Muted
              {#if activeTab === 'muted'}
                <span
                  class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
                ></span>
              {/if}
            </button>
            <button
              on:click={() => setTab('drafts')}
              class="px-4 py-2 text-sm font-medium transition-colors relative flex items-center gap-1"
              style="color: {activeTab === 'drafts'
                ? 'var(--color-text-primary)'
                : 'var(--color-text-secondary)'}"
            >
              <FloppyDiskIcon size={16} />
              Drafts
              {#if activeTab === 'drafts'}
                <span
                  class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"
                ></span>
              {/if}
            </button>
          {/if}
        </div>
      </div>
      {#if activeTab === 'posts' || activeTab === 'replies'}
        <div class="flex items-center gap-2 flex-shrink-0 pr-1">
          {#if $foodFilterSetting}
            <span class="text-sm whitespace-nowrap">
              🍳 <span class="text-caption">Only</span><span
                class="font-bold"
                style="color: var(--color-text-primary)">Food</span
              >
            </span>
          {:else}
            <span class="text-sm text-caption whitespace-nowrap">All posts</span>
          {/if}
          <button
            on:click={toggleFoodFilter}
            class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors {$foodFilterSetting
              ? 'bg-primary'
              : 'bg-accent-gray'}"
            aria-label={$foodFilterSetting ? 'Show all posts' : 'Show only food'}
          >
            <span
              class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform {$foodFilterSetting
                ? 'translate-x-6'
                : 'translate-x-1'}"
            />
          </button>
        </div>
      {/if}
    </div>
  </div>

  <!-- Profile Search (recipes, posts, replies) -->
  {#if activeTab === 'recipes' || activeTab === 'posts' || activeTab === 'replies'}
    <div class="mb-4 max-w-md">
      <div
        class="flex items-center gap-2 px-3 py-1.5 rounded-full text-sm"
        style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
      >
        <MagnifyingGlassIcon size={15} style="color: var(--color-caption);" />
        <input
          type="search"
          bind:value={profileSearchQuery}
          placeholder={`Search ${activeTab}...`}
          class="w-full bg-transparent outline-none text-sm"
          style="color: var(--color-text-primary);"
        />
      </div>
    </div>
  {/if}

  <!-- Tab Content -->
  {#if activeTab === 'recipes'}
    {#if hexpubkey && $mutedPubkeys.has(hexpubkey)}
      <!-- Muted user message for recipes tab -->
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
                d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
              ></path>
            </svg>
            <p class="text-lg font-medium">This user is muted</p>
            <p class="text-sm">You won't see recipes from this user.</p>
          </div>
          <button
            on:click={toggleMute}
            class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
          >
            Unmute User
          </button>
        </div>
      </div>
    {:else}
      {#if hexpubkey && $userPublickey === hexpubkey}
        <!-- Own-profile-only "Share My Recipes" action. Mounts inline
             above the Feed so the entry point lives where users
             already think of "my recipes". The component owns its
             own loading + empty-state + modal — page stays slim. -->
        <div class="mb-3 flex">
          <ShareMyRecipesAction
            pubkey={hexpubkey}
            displayName={String(profile?.display_name ?? profile?.name ?? '')}
          />
        </div>
      {/if}
      <Feed events={filteredRecipeEvents} {loaded} isProfileView={true} isOwnProfile={$userPublickey === hexpubkey} />
      {#if hasMoreRecipes}
        <div bind:this={recipeSentinel} class="py-4 text-center">
          {#if loadingMoreRecipes}
            <div class="text-caption text-sm">Loading more recipes...</div>
          {/if}
        </div>
      {/if}
    {/if}
  {:else if activeTab === 'posts'}
    <div class="max-w-2xl w-full mx-auto">
      {#if pinnedNotes.length > 0 && !profileSearchQuery.trim()}
        <section class="mb-4 flex flex-col gap-2">
          <div class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide" style="color: var(--color-caption);">
            <PushPinIcon size={14} weight="fill" />
            <span>Pinned</span>
          </div>
          {#each pinnedNotes as pinned (pinned.id)}
            <a
              href={`/${nip19.noteEncode(pinned.id)}`}
              class="block rounded-xl p-3.5 transition-colors hover:opacity-90"
              style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
            >
              <NoteContent content={pinned.content} event={pinned} maxLength={400} />
            </a>
          {/each}
        </section>
      {/if}
      <FoodstrFeedOptimized
        bind:this={foodstrFeedComponent}
        bind:authorFeedEmpty={postsFeedEmpty}
        authorPubkey={hexpubkey}
        authorScope="top-level"
        searchQuery={profileSearchQuery}
        authorHasRecipes={loaded && events.length > 0}
        hideFoodToggle={true}
        on:view-reads={goToReads}
      />
      {#if postsFeedEmpty && previewRecipes.length > 0}
        <!-- Both previews share one width (3×160px cards + 2×16px gaps) and
             sit centered on the same axis as the empty-state message above,
             so the empty state reads as one column, not a left-stuck strip. -->
        <section class="mt-8 max-w-[512px] mx-auto">
          <div class="flex items-center justify-between mb-4">
            <h2
              class="text-sm font-semibold uppercase tracking-wide"
              style="color: var(--color-text-secondary)"
            >
              Recipes
            </h2>
            <button
              on:click={() => setTab('recipes')}
              class="text-xs font-medium px-3 py-1.5 rounded-full transition-colors hover:opacity-80"
              style="background: var(--color-bg-secondary); color: var(--color-text-primary);"
            >
              View all
            </button>
          </div>
          <div
            class="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-6 justify-items-center items-start"
          >
            {#each previewRecipes as event (event.id)}
              <RecipeCard {event} />
            {/each}
          </div>
        </section>
      {/if}
      {#if postsFeedEmpty && readsLoaded && readsEvents.length > 0}
        <section class="mt-8 max-w-[512px] mx-auto">
          <div class="flex items-center justify-between mb-4">
            <h2
              class="text-sm font-semibold uppercase tracking-wide"
              style="color: var(--color-text-secondary)"
            >
              Reads
            </h2>
            <button
              on:click={() => setTab('reads')}
              class="text-xs font-medium px-3 py-1.5 rounded-full transition-colors hover:opacity-80"
              style="background: var(--color-bg-secondary); color: var(--color-text-primary);"
            >
              View all
            </button>
          </div>
          <div class="reads-feed-vertical">
            <ArticleFeed
              articles={formatReadsArticles(readsEvents.slice(0, READS_PREVIEW_COUNT))}
            />
          </div>
        </section>
      {/if}
      <div bind:this={postsSentinel} class="py-4 text-center"></div>
    </div>
  {:else if activeTab === 'replies'}
    <div class="max-w-2xl w-full mx-auto">
      <FoodstrFeedOptimized
        bind:this={foodstrRepliesFeedComponent}
        authorPubkey={hexpubkey}
        authorScope="replies"
        searchQuery={profileSearchQuery}
        hideFoodToggle={true}
        on:view-reads={goToReads}
      />
      <div bind:this={repliesSentinel} class="py-4 text-center"></div>
    </div>
  {:else if activeTab === 'media'}
    {#if !mediaLoaded}
      <!-- Skeleton grid -->
      <div class="media-grid">
        {#each Array(12) as _}
          <div class="media-tile-skeleton animate-pulse"></div>
        {/each}
      </div>
    {:else if mediaItems.length > 0}
      <div class="media-grid">
        {#each mediaItems as item}
          <a href={getMediaEventUrl(item.event)} class="media-tile">
            {#if item.type === 'video'}
              <video
                src={item.url}
                class="media-tile-img"
                on:error={handleMediaImgError}
                playsinline
                muted
                loop
              ></video>
              <div class="media-video-badge">
                <PlayIcon size={20} weight="fill" />
              </div>
            {:else}
              <img
                src={item.url}
                alt={item.alt || ''}
                loading="lazy"
                class="media-tile-img"
                on:error={handleMediaImgError}
              />
            {/if}
          </a>
        {/each}
      </div>
      {#if hasMoreMedia}
        <div bind:this={mediaSentinel} class="py-4 text-center">
          {#if loadingMoreMedia}
            <div class="text-caption text-sm">Loading more media...</div>
          {/if}
        </div>
      {/if}
    {:else}
      <div class="py-12 text-center">
        <div class="max-w-sm mx-auto space-y-4" style="color: var(--color-caption)">
          <div class="text-6xl mx-auto" aria-hidden="true">{mediaEmptyEmoji}</div>
          <p class="text-lg font-medium">No media yet</p>
          <p class="text-sm">This user hasn't posted any images or videos.</p>
        </div>
      </div>
    {/if}
  {:else if activeTab === 'reads'}
    {#if hexpubkey && $mutedPubkeys.has(hexpubkey)}
      <!-- Muted user message for reads tab -->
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
                d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
              ></path>
            </svg>
            <p class="text-lg font-medium">This user is muted</p>
            <p class="text-sm">You won't see articles from this user.</p>
          </div>
          <button
            on:click={toggleMute}
            class="px-4 py-2 bg-action text-on-action rounded-lg hover:bg-action-hover transition-colors"
          >
            Unmute User
          </button>
        </div>
      </div>
    {:else if !readsLoaded}
      <!-- Loading skeleton for reads -->
      <div class="reads-feed-vertical">
        {#each Array(3) as _}
          <div
            class="article-card-skeleton rounded-lg overflow-hidden animate-pulse"
            style="background-color: var(--color-bg-secondary); border: 1px solid var(--color-input-border);"
          >
            <div
              class="w-full h-48 bg-[var(--color-light-skeleton-base,var(--color-gray-200))]"
            ></div>
            <div class="p-5">
              <div
                class="h-6 w-3/4 rounded bg-[var(--color-light-skeleton-base,var(--color-gray-200))] mb-3"
              ></div>
              <div class="flex items-center gap-2 mb-3">
                <div
                  class="w-8 h-8 rounded-full bg-[var(--color-light-skeleton-base,var(--color-gray-200))]"
                ></div>
                <div
                  class="h-4 w-24 rounded bg-[var(--color-light-skeleton-base,var(--color-gray-200))]"
                ></div>
              </div>
              <div
                class="h-4 w-full rounded bg-[var(--color-light-skeleton-base,var(--color-gray-200))] mb-2"
              ></div>
              <div
                class="h-4 w-5/6 rounded bg-[var(--color-light-skeleton-base,var(--color-gray-200))]"
              ></div>
            </div>
          </div>
        {/each}
      </div>
    {:else if readsEvents.length > 0}
      {@const formattedArticles = formatReadsArticles(readsEvents)}
      <div class="reads-feed-vertical">
        <ArticleFeed articles={formattedArticles} />
      </div>
      {#if hasMoreReads}
        <div bind:this={readsSentinel} class="py-4 text-center">
          {#if loadingMoreReads}
            <div class="text-caption text-sm">Loading more articles...</div>
          {/if}
        </div>
      {/if}
    {:else}
      <div class="py-12 text-center">
        <div class="max-w-sm mx-auto space-y-4" style="color: var(--color-caption)">
          <div class="text-6xl mx-auto" aria-hidden="true">{readsEmptyEmoji}</div>
          <p class="text-lg font-medium">No articles found</p>
          <p class="text-sm">This user hasn't published any longform articles yet.</p>
        </div>
      </div>
    {/if}
  {:else if activeTab === 'following'}
    {#if !followingLoaded}
      <!-- Loading skeleton -->
      <div class="flex flex-col gap-3">
        {#each Array(6) as _}
          <div
            class="flex items-center gap-3 p-3 rounded-xl animate-pulse"
            style="background: var(--color-bg-secondary)"
          >
            <div
              class="w-10 h-10 rounded-full"
              style="background: var(--color-accent-gray, #e5e7eb)"
            ></div>
            <div class="flex-1">
              <div
                class="h-4 w-32 rounded"
                style="background: var(--color-accent-gray, #e5e7eb)"
              ></div>
              <div
                class="h-3 w-48 rounded mt-1.5"
                style="background: var(--color-accent-gray, #e5e7eb)"
              ></div>
            </div>
          </div>
        {/each}
      </div>
    {:else if followingFetchFailed}
      <div class="py-12 text-center">
        <UsersIcon size={48} class="mx-auto mb-4 opacity-30" />
        <p class="text-lg font-medium" style="color: var(--color-text-secondary)">
          Couldn't load following list
        </p>
        <p class="text-sm mt-1" style="color: var(--color-text-secondary)">
          Relay didn't respond in time. Try again later.
        </p>
      </div>
    {:else if followingProfiles.length === 0}
      <div class="py-12 text-center">
        <div class="text-6xl mx-auto mb-4" aria-hidden="true">{followingEmptyEmoji}</div>
        <p class="text-lg font-medium" style="color: var(--color-text-secondary)">
          Not following anyone yet
        </p>
      </div>
    {:else}
      <div class="flex flex-col gap-1">
        {#each followingProfiles as fp (fp.pubkey)}
          <a
            href="/user/{fp.npub}"
            class="flex items-center gap-3 p-3 rounded-xl transition-colors hover:opacity-80"
            style="background: var(--color-bg-secondary); border: 1px solid transparent;"
          >
            <Avatar pubkey={fp.pubkey} src={fp.picture || null} size={40} />
            <div class="flex-1 min-w-0">
              <div class="font-medium truncate" style="color: var(--color-text-primary)">
                {fp.name}
              </div>
              {#if fp.nip05}
                <div class="text-xs truncate" style="color: var(--color-text-secondary)">
                  {fp.nip05}
                </div>
              {/if}
            </div>
          </a>
        {/each}
      </div>
      {#if followingPageOffset < followingAllPubkeys.length}
        <div class="py-4 text-center">
          {#if followingLoadingMore}
            <div class="text-sm" style="color: var(--color-text-secondary)">Loading more...</div>
          {:else}
            <button
              on:click={loadMoreFollowing}
              class="px-4 py-2 rounded-lg text-sm font-medium transition-colors"
              style="background: var(--color-bg-secondary); color: var(--color-text-primary);"
            >
              Load more ({followingAllPubkeys.length - followingPageOffset} remaining)
            </button>
          {/if}
        </div>
      {/if}
    {/if}
  {:else if activeTab === 'drafts'}
    {#if $userPublickey === hexpubkey}
      <ProfileDrafts />
    {:else}
      <Feed {events} {loaded} isProfileView={true} isOwnProfile={$userPublickey === hexpubkey} />
      {#if hasMoreRecipes}
        <div bind:this={recipeSentinel} class="py-4 text-center">
          {#if loadingMoreRecipes}
            <div class="text-caption text-sm">Loading more recipes...</div>
          {/if}
        </div>
      {/if}
    {/if}
  {:else if activeTab === 'muted' && $userPublickey === hexpubkey && hexpubkey}
    <MuteListEditor pubkey={hexpubkey} />
  {/if}
</div>

<!-- Toast for npub copied -->
{#if npubToast}
  <div class="npub-toast" role="status" aria-live="polite">
    <CheckIcon size={16} weight="bold" class="text-green-500" />
    <span>npub copied</span>
  </div>
{/if}

{#if hexpubkey}
  <FollowersModal bind:open={followersModalOpen} pubkey={hexpubkey} />
{/if}

<style>
  /* Below xl (no sidebar) the banner is full-bleed to the viewport width.
     The content column is left-aligned (Option A) and inset by the layout +
     page horizontal padding (1rem + 1rem = 2rem), so pull the banner left by
     that amount and span the full viewport; #app-scroll's overflow-x-hidden
     clips any scrollbar overshoot. At xl it's contained to the content
     container (a fixed-size card, never wider than the top bar). */
  .banner-fullbleed {
    width: 100vw;
    margin-left: -2rem;
  }
  @media (min-width: 1280px) {
    .banner-fullbleed {
      width: auto;
      margin-left: 0;
      margin-right: 0;
    }
  }

  /* Ensure line-clamp works for bio text */
  :global(.line-clamp-4) {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  /* Vertical layout for reads feed on profile page. Cards match the
     posts-tab preview column width (512px = 3×160px recipe cards + gaps)
     and center on the section's center axis. */
  .reads-feed-vertical {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 24px;
    max-width: 100%;
  }

  .reads-feed-vertical :global(.article-feed-horizontal) {
    display: flex;
    flex-direction: column;
    gap: 24px;
    overflow-x: visible;
  }

  .reads-feed-vertical :global(.article-card-wrapper) {
    flex: none;
    width: 100%;
    max-width: 512px;
    height: auto;
  }

  .article-card-skeleton {
    width: 100%;
    max-width: 512px;
    height: 400px;
    display: flex;
    flex-direction: column;
  }

  /* Media grid */
  /* Mobile: tight square grid (Instagram-style) */
  .media-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 3px;
  }

  .media-tile {
    position: relative;
    aspect-ratio: 1;
    overflow: hidden;
    background: var(--color-accent-gray, #f3f4f6);
    border-radius: 2px;
    display: block;
    transition:
      transform 0.15s ease,
      box-shadow 0.15s ease;
  }

  .media-tile:hover {
    opacity: 0.85;
  }

  .media-tile-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .media-video-badge {
    position: absolute;
    top: 6px;
    right: 6px;
    background: rgba(0, 0, 0, 0.6);
    color: white;
    border-radius: 4px;
    padding: 2px 4px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .media-tile-skeleton {
    aspect-ratio: 1;
    background: var(--color-accent-gray, #e5e7eb);
    border-radius: 2px;
  }

  /* Desktop: thumbnail cards with rounded corners and spacing */
  @media (min-width: 768px) {
    .media-grid {
      grid-template-columns: repeat(4, 1fr);
      gap: 12px;
    }

    .media-tile {
      border-radius: 0.75rem;
      border: 1px solid var(--color-input-border, #e5e7eb);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
    }

    .media-tile:hover {
      opacity: 1;
      transform: translateY(-2px);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
    }

    .media-tile-img {
      border-radius: 0.75rem;
    }

    .media-tile-skeleton {
      border-radius: 0.75rem;
    }

    .media-video-badge {
      top: 8px;
      right: 8px;
      border-radius: 6px;
      padding: 3px 6px;
    }
  }

  /* Hide scrollbar on tab bar */
  .scrollbar-hide {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
  .scrollbar-hide::-webkit-scrollbar {
    display: none;
  }

  /* Toast notification */
  .npub-toast {
    position: fixed;
    bottom: calc(80px + env(safe-area-inset-bottom, 0px));
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 10px 18px;
    border-radius: 12px;
    font-size: 14px;
    font-weight: 500;
    color: var(--color-text-primary);
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15);
    z-index: 100;
    animation: toast-in 0.25s ease-out;
    pointer-events: none;
  }

  @keyframes toast-in {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(8px);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  }

  @media (min-width: 768px) {
    .npub-toast {
      bottom: 2rem;
    }
  }
</style>
