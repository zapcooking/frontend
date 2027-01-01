<script lang="ts">
  import { imetaAltByUrl } from '$lib/feed/imeta';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { browser } from '$app/environment';
  import TagLinks from './TagLinks.svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import BookmarkIcon from '../icons/BookmarkIcon.svelte';
  import PrinterIcon from 'phosphor-svelte/lib/Printer';
  import ZapIcon from '../icons/ZapIcon.svelte';
  import ShareIcon from 'phosphor-svelte/lib/Share';
  import DotsThreeIcon from 'phosphor-svelte/lib/DotsThree';
  import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import ShoppingCartIcon from 'phosphor-svelte/lib/ShoppingCart';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import LinkIcon from 'phosphor-svelte/lib/Link';
  import UserIcon from 'phosphor-svelte/lib/User';
  import TextAlignLeftIcon from 'phosphor-svelte/lib/TextAlignLeft';
  import BracketsCurlyIcon from 'phosphor-svelte/lib/BracketsCurly';
  import Button from '../Button.svelte';
  import ShareModal from '../ShareModal.svelte';
  import SaveButton from '../SaveButton.svelte';
  import { translateOption } from '$lib/state';
  import { translate } from '$lib/translation';
  import {
    parseMarkdown,
    extractAndGroupDirections,
    extractRecipeDetails,
    parseMarkdownForEditing,
    mentionNamesVersion
  } from '$lib/parser';
  import { sanitizeHTML } from '$lib/sanitize';
  import { afterNavigate, goto } from '$app/navigation';
  import { saveDraft } from '$lib/draftStore';
  import { clickOutside } from '$lib/clickOutside';
  import TotalZaps from './TotalZaps.svelte';
  import OverviewCard from './OverviewCard.svelte';
  import TotalLikes from './TotalLikes.svelte';
  import TotalComments from './TotalComments.svelte';
  import { getPlaceholderImage } from '$lib/placeholderImages';
  import NoteRepost from '../NoteRepost.svelte';
  import CommentThread from '../comments/CommentThread.svelte';
  import PlatedBy from './PlatedBy.svelte';
  import PlateItPrompt from './PlateItPrompt.svelte';
  import {
    createCommentSubscription,
    type CommentSubscription
  } from '$lib/comments/subscription';
  import { createSubscriptionSlot } from '$lib/comments/subscriptionSlot';
  import { moderatedSubscription } from '$lib/comments/moderation';
  import {
    ensureReadsModerationLoaded,
    isBlockedReadsPointerClient,
    readsModerationReady,
    readsModerationVersion
  } from '$lib/reads/moderationClient';
  import { PLATED_ENABLED, plateableRecipe, platedRecipeOf } from '$lib/plated/plated';
  import {
    findPlatedCard,
    followPlatedDeepLink,
    onUserScrollIntent,
    platedIdFromHash,
    scrollToCommentsSection,
    scrollToPlatedCard
  } from '$lib/plated/navigate';
  import RecipeReactionPills from './RecipeReactionPills.svelte';
  import TopZappers from './TopZappers.svelte';
  import ZapModal from '../ZapModal.svelte';
  import { requestProvider } from 'webln';
  import { canOneTapZap, sendOneTapZap } from '$lib/oneTapZap';
  import { zapMayStillGoThrough } from '$lib/zapPending';
  import { nip19 } from 'nostr-tools';
  import Modal from '../Modal.svelte';
  import AuthorProfile from '../AuthorProfile.svelte';
  import { RECIPE_TAGS, isHiddenRecipeCoordinate } from '$lib/consts';
  import { formatCoordinate } from '$lib/coordinate';
  import { isPantryOnly } from '$lib/pantryPosts';
  import { askCheffyRecipeFlag } from '$lib/cheffyRecipeFlag';
  import { buildRecipePageContext } from '$lib/cheffyRecipeContext';
  import {
    attachCheffyRecipe,
    cheffyAttachedRecipe,
    cheffyPendingSignInRecipe,
    cheffyRecipeDocked,
    detachCheffyRecipe,
    syncCheffyRecipe
  } from '$lib/stores/cheffyChat';
  import CheffyIcon from '../icons/CheffyIcon.svelte';
  import { recipeCategories, recipePublishedAt, recipeSourceUrl } from '$lib/recipeAddress';
  import { onMount, onDestroy } from 'svelte';
  import RecipeEditDialog from '../RecipeEditDialog.svelte';
  import { openedUnchecked } from '$lib/recipeBasis';
  import { resolveProfileByPubkey } from '$lib/profileResolver';
  import { buildCanonicalRecipeShareUrl } from '$lib/utils/share';
  import DirectionsPhases from './DirectionsPhases.svelte';
  import Ingredients from './Ingredients.svelte';
  import AddToListModal from '../grocery/AddToListModal.svelte';
  import PrintRecipeModal from './PrintRecipeModal.svelte';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';
  import FlagIcon from 'phosphor-svelte/lib/Flag';
  import NourishModal from '../nourish/NourishModal.svelte';
  import NourishPill from '../nourish/NourishPill.svelte';
  import { resolveScore } from '$lib/nourish/scoreResolver';
  import { NOURISH_PROMPT_VERSION } from '$lib/nourish/types';
  import { membershipStatusMap, queueMembershipLookup, type MembershipStatus } from '$lib/stores/membershipStatus';
  import ReportArticleModal from '../reads/ReportArticleModal.svelte';
  import MediaLightbox from '../MediaLightbox.svelte';
  import SensitiveCover from '../SensitiveCover.svelte';
  import { SENSITIVE_LABEL, isCovered, isSensitive, revealedPosts } from '$lib/contentWarning';
  import { proseImageLightbox, proseImageUrls } from '$lib/proseImageLightbox';
  import {
    ingredientParts,
    withoutIngredientsSection,
    type IngredientPart
  } from '$lib/recipe/sections';
  import BroadcastIcon from 'phosphor-svelte/lib/Broadcast';
  import { goLiveAccess, LIVE_MEMBERSHIP_PATH } from '$lib/live/config';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { sousChefCookFlag } from '$lib/souschef/cook/flag';
  import { contextFromRecipePage } from '$lib/souschef/cook/context';
  import { openSousChefCooking } from '$lib/souschef/cook/open';
  import CookingPotIcon from 'phosphor-svelte/lib/CookingPot';
  import { structuredContentMarkdown } from '$lib/structuredLongform';
  import { responsiveImg } from '$lib/landing/responsiveImg';
  import { retryOriginal } from '$lib/imageRetry';

  let heroFallbackUrls = new Set<string>();

  export let event: NDKEvent;
  export let naddr: string = '';
  /**
   * `event` is an unpublished draft: the recipe itself looks and works as it will
   * once published, without what needs it on relays (likes, comments, zaps, saving).
   */
  export let preview = false;

  // A draft is private: translating would send its text to the translation service.
  $: translating = !!$translateOption.lang && !preview;

  /** Open the print options. */
  export function openPrint() {
    printModalOpen = true;
  }

  // Compute naddr if not provided
  $: computedNaddr =
    naddr ||
    nip19.naddrEncode({
      identifier: event.replaceableDTag(),
      pubkey: event.pubkey,
      kind: event.kind || 30023
    });
  let zapModal = false;
  let zapRefreshKey = 0;
  let isZapping = false;
  let zapSuccess = false;
  let zapSuccessAmount = 0;
  let shareModal = false;
  let groceryModal = false;
  let printModalOpen = false;
  let menuOpen = false;
  let copiedId = false;
  let copiedLink = false;
  let copiedNpub = false;
  let copiedText = false;
  let copiedJson = false;
  let copyTimeout: ReturnType<typeof setTimeout> | null = null;
  let deleteConfirmOpen = false;
  let isDeleting = false;
  let isEditingRecipe = false;
  /** Tapped Edit, and it was deleted somewhere else. */
  let editDeleted = false;
  let left = false;
  let reportOpen = false;
  let nourishModalOpen = false;
  let nourishPreviewScore: number | null = null;
  let nourishGut: number | null = null;
  let nourishProtein: number | null = null;
  let nourishRealFood: number | null = null;

  // Load Nourish score preview (non-blocking, client-only)
  let lastNourishEventId: string | null = null;

  $: if (browser && event && isActualRecipe && !preview) {
    loadNourishPreview();
  }

  function applyNourishScores(scores: import('$lib/nourish/types').NourishScores) {
    nourishPreviewScore = scores.overall.score;
    nourishGut = scores.gut.score;
    nourishProtein = scores.protein.score;
    nourishRealFood = scores.realFood.score;
  }

  function loadNourishPreview() {
    // Reset when event changes (e.g., recipe prop swap) to avoid showing stale scores
    if (lastNourishEventId !== event.id) {
      lastNourishEventId = event.id;
      nourishPreviewScore = null;
      nourishGut = null;
      nourishProtein = null;
      nourishRealFood = null;
    }

    const targetEventId = event.id;
    const recipePubkey = event.author?.hexpubkey || event.pubkey;
    const recipeDTag = event.tags.find((t: string[]) => t[0] === 'd')?.[1] || '';

    // Resolver walks L2 → L3 → L4 gathering every candidate and picks
    // the max-createdAt winner (write-through across layers handled
    // internally). Invalid keys return a miss + emit a warn. Every
    // call still awaits the pantry query in order to reconcile local
    // state against the authoritative source — L2/L3 hits don't
    // short-circuit the pantry read in commit 3's algorithm.
    if ($ndk) {
      resolveScore($ndk, {
        recipePubkey,
        recipeDTag,
        promptVersion: NOURISH_PROMPT_VERSION
      }).then((result) => {
        if (event.id !== targetEventId) return;
        if (result.status === 'hit') applyNourishScores(result.entry.scores);
      }).catch(() => {});
    }
  }

  // Membership check for Nourish
  let membershipMap: Record<string, MembershipStatus> = {};
  const unsubMembership = membershipStatusMap.subscribe((v) => { membershipMap = v; });
  $: if ($userPublickey) queueMembershipLookup($userPublickey);
  $: normalizedPk = String($userPublickey || '').trim().toLowerCase();
  $: hasMembership = Boolean(membershipMap[normalizedPk]?.active);

  // Check if current user owns this recipe
  $: isOwner = $userPublickey && $userPublickey === event.author.pubkey;

  let ingredientScale = 1;

  // Check if this is an actual recipe (has recipe-related tags) vs a general longform article
  // Only recipes should show "Add to Grocery List"
  // Sous Chef cooking (flag off by default): public recipes with directions.
  $: canCookWithSousChef =
    !preview && $sousChefCookFlag && isActualRecipe && event.kind === 30023 && directionsPhases.length > 0;

  $: recipeDTag = event?.replaceableDTag?.() || event?.tags?.find((t) => t[0] === 'd')?.[1] || '';
  $: recipeCoord =
    event && event.kind === 30023 && event.pubkey && recipeDTag
      ? formatCoordinate({ kind: 30023, pubkey: event.pubkey.toLowerCase(), identifier: recipeDTag })
      : '';
  // Ask Cheffy: public kind-30023 recipes only (no drafts, previews, gated 35000,
  // hidden coordinates, or Pantry-only recipes). Shown even without directions.
  $: canAskCheffy = Boolean(
    !preview &&
      $askCheffyRecipeFlag &&
      isActualRecipe &&
      event?.kind === 30023 &&
      recipeCoord &&
      !covered &&
      !isHiddenRecipeCoordinate(30023, event.pubkey, recipeDTag) &&
      !isPantryOnly(event)
  );

  function buildCurrentRecipeCheffyContext(scale: number) {
    if (!event || !recipeCoord) return null;
    return buildRecipePageContext(
      { title: recipeTitle, content: event.content || '' },
      { a: recipeCoord, scale }
    );
  }

  function askCheffyAboutRecipe() {
    // Sous correction #6: re-check isPantryOnly right at tap time.
    if (!canAskCheffy || !event || isPantryOnly(event)) return;
    const contextInput = buildCurrentRecipeCheffyContext(ingredientScale);
    if (!contextInput) return;
    attachCheffyRecipe(contextInput, { surface: 'recipe', hasSwaps: false });
  }

  // Keep Cheffy synced live when the cook changes ingredient scaling on desktop,
  // and never leave a previous recipe attached after navigating to a different one.
  // Pass `ingredientScale` lexically here so Svelte 4 tracks scale changes.
  $: if (browser && event && !preview) {
    const currentScale = ingredientScale;
    const attached = $cheffyAttachedRecipe;
    const pending = $cheffyPendingSignInRecipe;
    if (recipeCoord && (attached?.a === recipeCoord || pending?.a === recipeCoord)) {
      if (!canAskCheffy || isPantryOnly(event)) {
        detachCheffyRecipe();
      } else {
        const contextInput = buildCurrentRecipeCheffyContext(currentScale);
        if (contextInput) {
          syncCheffyRecipe(contextInput, { surface: 'recipe', hasSwaps: false });
        }
      }
    } else if (attached && recipeCoord && attached.a !== recipeCoord) {
      detachCheffyRecipe();
    }
  }

  function cookWithSousChef() {
    // The multiplier picked on the ingredient list, as Ingredients.svelte stores it.
    let scale = ingredientScale;
    if (scale === 1) {
      try {
        const n = parseFloat(localStorage.getItem(`recipe_ingredients_scale:${event.id}`) || '1');
        if (Number.isFinite(n) && n > 0) scale = n;
      } catch {
        scale = 1;
      }
    }
    const ctx = contextFromRecipePage({
      kind: event.kind,
      pubkey: event.pubkey,
      identifier: event.replaceableDTag(),
      recipeServings: recipeDetails.servings,
      scale
    });
    if (ctx) openSousChefCooking(ctx);
  }

  $: isActualRecipe =
    event &&
    event.tags.some((tag) => tag[0] === 't' && RECIPE_TAGS.includes(tag[1]?.toLowerCase() || ''));

  // One comment subscription per recipe, shared by the thread and the
  // Plated row. This component owns it: the slot stops the previous
  // recipe's subscription before opening the next, so a recipe change on a
  // mounted page never shows the old recipe's comments or plates.
  const commentSlot = createSubscriptionSlot<CommentSubscription>();
  let commentSub: CommentSubscription | null = null;
  $: platedRecipe = platedRecipeOf(event as { kind?: number; pubkey?: string; tags?: string[][] });
  // Only recipes can be plated: an article gets no prompt and no row (its
  // plated posts stay normal comments — CommentCard's platedCard checks too).
  $: plateable = !preview && PLATED_ENABLED && !!plateableRecipe(event);

  // Go live with this recipe attached. Shown to everyone: a confirmed
  // non-member sees a Cook+ label and is taken to the membership page;
  // anyone else goes to the host page, where the server decides. Any
  // recipe may be cooked live, the host's own or another cook's.
  $: liveAccess = goLiveAccess(normalizedPk ? membershipMap[normalizedPk] : undefined);
  async function goLiveWithRecipe() {
    if (!platedRecipe) return;
    if (!(await requireAuth({ kind: 'post', reason: 'Sign in to go live' }))) return;
    if (liveAccess === 'non_member') {
      goto(LIVE_MEMBERSHIP_PATH);
      return;
    }
    const params = new URLSearchParams({ a: platedRecipe.address, title: recipeTitle });
    goto(`/live/new?${params.toString()}`);
  }
  $: if ($ndk && !preview) {
    const root = event;
    commentSub = commentSlot.retarget(platedRecipe?.address ?? root.id, () =>
      createCommentSubscription($ndk, root, { closeOnEose: false, applyMuteFilter: false })
    );
  }

  // What the thread and the Plated row both render: the shared stream with
  // site moderation applied (admin-blocked event ids / authors and the
  // replies under them). Re-filters when the moderation overlay arrives.
  onMount(ensureReadsModerationLoaded);

  // The posting moment: the new plate goes straight into the shared stream
  // (thread + row), then the row scrolls into view if the plate made it in.
  let platedRow: PlatedBy | null = null;
  function handlePlated(posted: NDKEvent) {
    commentSub?.addLocal(posted);
    void platedRow?.reveal(posted.id);
  }
  $: shownComments = commentSub
    ? moderatedSubscription(commentSub, readsModerationVersion, isBlockedReadsPointerClient)
    : null;

  // A notification's `#plated-<id>` link: go to that card once moderation
  // has settled and the card is in the thread, else to the comments. Stops
  // if the visitor scrolls first, on navigation and on unmount. Started on
  // mount too: this component mounts after the page's event fetch, i.e.
  // after the navigation that afterNavigate would otherwise report.
  let cancelPlatedLink: (() => void) | null = null;
  function followPlatedHash() {
    cancelPlatedLink?.();
    cancelPlatedLink = null;
    const id = platedIdFromHash(location.hash);
    if (!id || !plateable) return;
    cancelPlatedLink = followPlatedDeepLink(id, {
      findCard: findPlatedCard,
      isReady: () => $readsModerationReady,
      goToCard: scrollToPlatedCard,
      goToComments: scrollToCommentsSection,
      onUserScroll: onUserScrollIntent
    });
  }
  onMount(followPlatedHash);
  afterNavigate(followPlatedHash);

  onDestroy(() => {
    left = true;
    cancelPlatedLink?.();
    unsubMembership();
    if (copyTimeout) clearTimeout(copyTimeout);
    commentSlot.stop();
    commentSub = null;
  });

  // Track if author has a lightning address (can receive zaps)
  let authorCanReceiveZaps = true; // Default to true while loading
  let authorLightningCheckComplete = false;

  // Construct the canonical recipe URL for sharing (uses short /r/ format)
  $: shareUrl = buildCanonicalRecipeShareUrl(computedNaddr);

  // Get recipe title and image for sharing
  $: recipeTitle =
    event.tags.find((t) => t[0] === 'title')?.[1] ||
    event.tags.find((t) => t[0] === 'd')?.[1] ||
    'Recipe';
  $: recipeImage = event.tags.find((t) => t[0] === 'image')?.[1] || getPlaceholderImage(event.id);

  onMount(async () => {
    if (preview) return;
    // Check if author has a lightning address
    try {
      const profile = await resolveProfileByPubkey(event.author.pubkey, $ndk);
      authorCanReceiveZaps = !!profile?.lud16;
    } catch (error) {
      console.warn('Failed to check author lightning address:', error);
      authorCanReceiveZaps = false;
    }
    authorLightningCheckComplete = true;
  });

  function handleZapComplete() {
    // Increment key to force TotalZaps to remount and refetch
    zapRefreshKey++;
  }

  async function handleZapClick() {
    if (!authorCanReceiveZaps || isOwner) return;

    if (canOneTapZap()) {
      isZapping = true;
      try {
        console.log('[Recipe] Sending one-tap zap...');
        const result = await sendOneTapZap(event);
        console.log('[Recipe] One-tap zap result:', result);
        if (result.success) {
          // Show success feedback
          zapSuccessAmount = result.amount || 0;
          zapSuccess = true;
          setTimeout(() => {
            zapSuccess = false;
            handleZapComplete();
          }, 1500);
        } else if (!zapMayStillGoThrough(result)) {
          console.log('[Recipe] One-tap zap failed, opening modal. Error:', result.error);
          zapModal = true;
        }
      } catch (e) {
        console.error('[Recipe] One-tap zap exception:', e);
        zapModal = true;
      } finally {
        isZapping = false;
      }
    } else {
      zapModal = true;
    }
  }

  async function copyToClipboard(text: string, flag: 'id' | 'link' | 'npub' | 'text' | 'json') {
    if (!browser) return;
    try {
      await navigator.clipboard.writeText(text);
      copiedId = false;
      copiedLink = false;
      copiedNpub = false;
      copiedText = false;
      copiedJson = false;
      if (flag === 'id') copiedId = true;
      else if (flag === 'link') copiedLink = true;
      else if (flag === 'npub') copiedNpub = true;
      else if (flag === 'text') copiedText = true;
      else if (flag === 'json') copiedJson = true;
      if (copyTimeout) clearTimeout(copyTimeout);
      copyTimeout = setTimeout(() => {
        copiedId = false;
        copiedLink = false;
        copiedNpub = false;
        copiedText = false;
        copiedJson = false;
        copyTimeout = null;
        menuOpen = false;
      }, 800);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  }

  async function handleCopyId() {
    await copyToClipboard(computedNaddr, 'id');
  }

  async function handleCopyLink() {
    await copyToClipboard(shareUrl, 'link');
  }

  async function handleCopyNpub() {
    const authorPubkey = event.author?.hexpubkey || event.pubkey;
    await copyToClipboard(nip19.npubEncode(authorPubkey), 'npub');
  }

  async function handleCopyText() {
    await copyToClipboard(event.content || '', 'text');
  }

  async function handleCopyJson() {
    const raw = (event as unknown as { rawEvent?: () => unknown }).rawEvent?.() ?? {
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig
    };
    await copyToClipboard(JSON.stringify(raw, null, 2), 'json');
  }

  async function handleEdit() {
    if (isEditingRecipe) return;

    isEditingRecipe = true;

    try {
      const shown = event;
      let latest = shown;
      let unchecked = false;
      // Publishing the edit replaces the recipe, so start from its newest version.
      const isPublic = shown.kind === 30023 && !!shown.tagValue('d');
      if (isPublic) {
        const { beforeEditing } = await import('$lib/recipeVersions');
        const address = `30023:${shown.pubkey}:${shown.tagValue('d')}`;
        const found = await beforeEditing($ndk, address, shown);
        // They left, or went to another recipe.
        if (left || event.pubkey !== shown.pubkey || event.tagValue('d') !== shown.tagValue('d')) return;
        if (found.status === 'deleted') {
          editDeleted = true;
          return;
        }
        if (found.status === 'newer') latest = new NDKEvent($ndk, found.event);
        unchecked = found.status === 'not-checked';
      }

      // Extract recipe data from event tags
      const title = latest.tagValue('title') || latest.tagValue('d') || '';
      const images = latest.getMatchingTags('image').map((t) => t[1]) || [];
      const summary = latest.tagValue('summary') || '';

      const dTag = latest.tagValue('d');

      // Parse markdown content to extract structured data (use lenient parser for editing)
      const info = parseMarkdownForEditing(latest.content, { keepEveryLine: true });

      const draftData = {
        title,
        images,
        // Published again here, so the edit replaces this recipe whatever its title is now.
        address:
          dTag && latest.kind === 30023
            ? formatCoordinate({ kind: 30023, pubkey: latest.pubkey, identifier: dTag })
            : undefined,
        // Keep NIP-92 alt text so editing doesn't strip it on republish
        imageAlts: Object.fromEntries(imetaAltByUrl(latest)),
        tags: recipeCategories(latest.tags),
        summary,
        chefsnotes: info.chefNotes || '',
        preptime: info.information?.prepTime || '',
        cooktime: info.information?.cookTime || '',
        servings: info.information?.servings || '',
        ingredients: info.ingredients,
        directions: info.directions,
        additionalMarkdown: info.additionalMarkdown || '',
        otherSections: info.otherSections,
        sourceUrl: recipeSourceUrl(latest.tags),
        publishedAt: recipePublishedAt(latest.tags),
        basis: isPublic ? { version: { id: latest.id, at: latest.created_at ?? 0 } } : undefined
      };

      // Save draft - returns the saved draft directly, no need to wait
      const { draftId } = saveDraft(draftData, undefined, false);

      if (unchecked && draftId) openedUnchecked.add(draftId);

      // Navigate to edit page
      goto(`/create?draft=${draftId}`);
    } catch (error) {
      console.error('[Recipe] Failed to prepare edit:', error);
      alert('Failed to open recipe for editing. Please try again.');
    } finally {
      isEditingRecipe = false;
      menuOpen = false;
    }
  }

  async function handleDelete() {
    if (isDeleting) return;
    isDeleting = true;

    try {
      // For addressable events the most reliable deletion method is to publish a
      // replacement event with the same kind and 'd' tag but marked as deleted.
      // This overwrites the original on relays.
      // This component renders two recipe kinds — public (30023) and the
      // retired premium kind (GATED_RECIPE_KIND, 35000, still on relays) — and
      // the tombstone must carry the SAME kind as the event being deleted, or
      // it lands at a different address and overwrites whatever else lives
      // there. Both kinds derived their 'd' tag from the title identically, so
      // a hardcoded 30023 here would blank the author's public recipe when
      // they delete a premium one of the same name.
      const deleteKind = event.kind ?? 30023;
      const deleteEvent = new NDKEvent($ndk);
      deleteEvent.kind = deleteKind;
      deleteEvent.content = ''; // Empty content

      // Must use the same 'd' tag to replace the original
      const dTag = event.replaceableDTag();
      if (dTag) {
        deleteEvent.tags.push(['d', dTag]);
      }

      // Mark as deleted so clients know to hide it
      deleteEvent.tags.push(['deleted', 'true']);
      deleteEvent.tags.push(['title', '[Deleted]']);

      await deleteEvent.publish();

      // Also publish a kind 5 deletion request for clients that support it
      const deletionRequest = new NDKEvent($ndk);
      deletionRequest.kind = 5;
      deletionRequest.content = 'Recipe deleted by author';
      deletionRequest.tags.push(['e', event.id]);
      if (dTag) {
        deletionRequest.tags.push(['a', `${deleteKind}:${event.pubkey}:${dTag}`]);
      }
      deletionRequest.tags.push(['k', String(deleteKind)]);

      await deletionRequest.publish();

      // Navigate away after successful deletion
      goto('/');
    } catch (error) {
      console.error('Failed to delete recipe:', error);
      alert('Failed to delete recipe. Please try again.');
    } finally {
      isDeleting = false;
      deleteConfirmOpen = false;
    }
  }

  // Image lightbox: the same MediaLightbox posts use. Cover images and
  // images in the body share one gallery, so swiping from a body image
  // can reach the cover and back.
  let imageModalOpen = false;
  let lightboxImages: { url: string; alt: string }[] = [];
  let selectedImageIndex = 0;
  let articleEl: HTMLElement;

  function openImageModal(imageUrl: string) {
    const body = articleEl ? proseImageUrls(articleEl) : [];
    const urls = [...new Set([...uniqueImages.map((img) => img[1]), ...body, imageUrl])];
    lightboxImages = urls.map((url) => ({ url, alt: imageAltByUrl.get(url) || '' }));
    selectedImageIndex = Math.max(0, urls.indexOf(imageUrl));
    imageModalOpen = true;
  }

  function closeImageModal() {
    imageModalOpen = false;
  }

  /*const firstTag = recipeTags.find(
    (e) => e.title.toLowerCase().replaceAll(' ', '-') == event.getMatchingTags("t").filter((t) => t[1].slice(13)[0])[0][1].slice(13)
  );*/

  // Carousel: track element and current index for dots/arrows
  let carouselEl: HTMLDivElement;
  let carouselIndex = 0;
  function updateCarouselIndex() {
    if (!carouselEl || uniqueImages.length <= 1) return;
    const width = carouselEl.clientWidth;
    if (width <= 0) return;
    const index = Math.round(carouselEl.scrollLeft / width);
    const clamped = Math.min(index, uniqueImages.length - 1);
    if (clamped !== carouselIndex) carouselIndex = clamped;
  }
  function carouselPrev() {
    if (!carouselEl || uniqueImages.length <= 1) return;
    const width = carouselEl.clientWidth;
    carouselEl.scrollBy({ left: -width, behavior: 'smooth' });
  }
  function carouselNext() {
    if (!carouselEl || uniqueImages.length <= 1) return;
    const width = carouselEl.clientWidth;
    carouselEl.scrollBy({ left: width, behavior: 'smooth' });
  }

  // Deduplicate image tags by URL, use placeholder if no images or all images are empty.
  // General long-form articles are the exception: the stock placeholder
  // reads fine at thumbnail size but not as a full-width hero, so articles
  // without a real image get no carousel at all (the render guards on
  // length). Recipes keep the placeholder — a cooking post without a
  // photo is still expected to show one.
  // NIP-92 imeta alt text keyed by image URL (recipes and article covers)
  $: imageAltByUrl = imetaAltByUrl(event);
  // ALT badge on a carousel slide opens the description in a dialog
  // (matches the feed carousel: alt should be inspectable, not just
  // announced to screen readers).
  let altDialogOpen = false;
  let altDialogText = '';
  function showImageAlt(url: string) {
    altDialogText = imageAltByUrl.get(url) || '';
    if (altDialogText) altDialogOpen = true;
  }
  $: uniqueImages = (() => {
    const images = event.tags
      .filter((e) => e[0] === 'image' && e[1] && e[1].trim() !== '')
      .filter((img, index, arr) => arr.findIndex((t) => t[1] === img[1]) === index);
    // If no valid images, return a placeholder (recipes only)
    if (images.length === 0) {
      return isActualRecipe ? [['image', getPlaceholderImage(event.id)]] : [];
    }
    return images;
  })();

  // An article marked as sensitive: the cover takes the picture's place, and
  // its Show button opens the title and text with it. Recipes aren't covered.
  $: covered = !isActualRecipe && isCovered(event, $revealedPosts);

  // Extract and group directions
  $: directionsData = extractAndGroupDirections(event.content);
  $: directionsPhases = directionsData.directions;
  $: markdownWithoutDirections = directionsData.markdownWithoutDirections;

  // Extract recipe details for Quick Overview
  $: recipeDetails = extractRecipeDetails(event.content);

  // Split markdown into parts: before Directions and after Directions
  // Also remove the Details section since it's now shown in the OverviewCard
  // JSON long-form content (venue listings) renders as markdown, not raw JSON
  $: bodyContent =
    structuredContentMarkdown(
      event.content,
      uniqueImages.map((tag) => tag[1])
    ) ?? event.content;

  $: {
    const content = bodyContent;
    const directionsIndex = content.indexOf('## Directions');
    let beforeDirections = '';

    if (directionsIndex === -1) {
      beforeDirections = content;
      markdownAfterDirections = '';
    } else {
      // Find the end of Directions section (next ## heading or end of content)
      const afterDirections = content.slice(directionsIndex);
      // Look for next section heading (## followed by space and non-#)
      const nextSectionMatch = afterDirections.match(/\n## [A-Za-z]/);
      if (nextSectionMatch && nextSectionMatch.index !== undefined) {
        const nextSectionIndex = directionsIndex + nextSectionMatch.index;
        beforeDirections = content.slice(0, directionsIndex);
        markdownAfterDirections = content.slice(nextSectionIndex);
      } else {
        // Directions is the last section
        beforeDirections = content.slice(0, directionsIndex);
        markdownAfterDirections = '';
      }
    }

    // Remove the Details section from the rendered markdown (it's shown in OverviewCard)
    // Match "## Details" followed by content until next "##" heading or end
    const detailsSectionRegex = /## Details\s*\n[\s\S]*?(?=\n## |$)/i;
    if (detailsSectionRegex.test(beforeDirections)) {
      beforeDirections = beforeDirections.replace(detailsSectionRegex, '').trim();
    }

    // Extract the Ingredients list so it can render as a checkbox component
    // outside the prose markdown. Strip the section from the prose-rendered
    // chunk so we don't get a duplicate bullet list.
    // Shared with the Go live recipe panel ($lib/recipe/sections).
    const parts = ingredientParts(beforeDirections);
    if (parts.length > 0 || /## Ingredients\s*\n/i.test(beforeDirections)) {
      ingredients = parts;
      markdownBeforeDirections = withoutIngredientsSection(beforeDirections);
    } else {
      ingredients = [];
      markdownBeforeDirections = beforeDirections;
    }
  }

  let ingredients: IngredientPart[] = [];
  let markdownBeforeDirections = '';
  let markdownAfterDirections = '';

  let parsedBeforeDirections = '';
  let parsedAfterDirections = '';
  // Parse markdown once and reuse in template (avoids 3x redundant parsing per section).
  // $mentionNamesVersion is a dependency so profile mentions re-render
  // with real names when their queued lookups land — the first parse
  // renders shortened npubs, and without this the article never re-parsed.
  $: parsedBeforeDirections = markdownBeforeDirections
    ? parseMarkdown(markdownBeforeDirections, $mentionNamesVersion)
    : '';
  $: parsedAfterDirections = markdownAfterDirections
    ? parseMarkdown(markdownAfterDirections, $mentionNamesVersion)
    : '';
</script>

{#if zapModal}
  <ZapModal bind:open={zapModal} {event} on:zap-complete={handleZapComplete} />
{/if}

{#if shareModal}
  <ShareModal
    bind:open={shareModal}
    url={shareUrl}
    post={{ pubkey: event.pubkey, identifier: event.replaceableDTag() }}
    title={!isActualRecipe && isSensitive(event) ? SENSITIVE_LABEL : recipeTitle}
    imageUrl={!isActualRecipe && isSensitive(event) ? '' : recipeImage}
  />
{/if}

{#if reportOpen}
  <ReportArticleModal
    bind:open={reportOpen}
    pubkey={event.pubkey}
    eventId={event.id}
    naddr={computedNaddr}
    event={event.rawEvent()}
  />
{/if}

<!-- Add to Grocery List Modal -->
{#if groceryModal}
  <AddToListModal bind:open={groceryModal} recipeEvent={event} />
{/if}

<!-- Print Recipe Modal -->
{#if printModalOpen}
  <PrintRecipeModal
    bind:open={printModalOpen}
    {event}
    images={uniqueImages.map((img) => img[1])}
    {recipeDetails}
    {directionsPhases}
  />
{/if}

<!-- Nourish Modal -->
{#if nourishModalOpen}
  <NourishModal bind:open={nourishModalOpen} {event} {hasMembership} />
{/if}

<!-- Image description (NIP-92 alt text) -->
{#if altDialogOpen}
  <Modal bind:open={altDialogOpen} compact autoHeight floatingClose>
    <span slot="title" class="alt-dialog-title">Description</span>
    <p
      class="text-[0.9375rem] leading-normal whitespace-pre-wrap break-words"
      style="color: var(--color-text-primary);"
    >
      {altDialogText}
    </p>
  </Modal>
{/if}

{#if editDeleted}
  <RecipeEditDialog
    found={{ status: 'deleted', at: 0 }}
    opening
    onClose={() => (editDeleted = false)}
  />
{/if}

<!-- Delete Confirmation Modal -->
{#if deleteConfirmOpen}
  <Modal bind:open={deleteConfirmOpen} noHeader>
    <div class="flex flex-col gap-3">
      <h2 class="text-xl font-semibold" style="color: var(--color-text-primary);">Delete Recipe?</h2>
      <p class="text-sm" style="color: var(--color-text-secondary);">
        Are you sure you want to delete this recipe? This action cannot be undone.
      </p>
      <div class="flex gap-3 justify-end">
        <Button primary={false} on:click={() => (deleteConfirmOpen = false)}>Cancel</Button>
        <button
          class="text-white rounded-full whitespace-nowrap flex items-center justify-center gap-2 px-4 py-2.5 font-semibold transition duration-300 bg-red-600 hover:bg-red-700 disabled:bg-red-600/50"
          on:click={handleDelete}
          disabled={isDeleting}
        >
          {isDeleting ? 'Deleting...' : 'Delete'}
        </button>
      </div>
    </div>
  </Modal>
{/if}

<!-- No mx-auto: the reading column is left-anchored at the same content
     margin as the feed on desktop (the layout's px-4/lg:pl-[26px]), which
     centering here used to break. -->
<article
  class="max-w-[760px]"
  class:cheffy-recipe-docked={$cheffyRecipeDocked}
  bind:this={articleEl}
>
  {#if event}
    <div class="flex flex-col gap-6">
      <div class="flex flex-col gap-4">
        <h1>
          {covered
            ? SENSITIVE_LABEL
            : event.tags.find((e) => e[0] === 'title')?.[1]
            ? event.tags.find((e) => e[0] === 'title')?.[1]
            : event.tags.find((e) => e[0] === 'd')?.[1]}
        </h1>
        <TagLinks {event} />

        <!-- Author + Action Buttons Row -->
        <div class="flex justify-between items-center gap-4">
          <!-- Left: Author Profile -->
          <AuthorProfile pubkey={event.author.pubkey} timestamp={event.created_at} toKitchenPage />

          <!-- Right: Go live and Save -->
          {#if !preview}
          <div class="flex gap-2 items-center">
            {#if isActualRecipe && platedRecipe}
              <button
                type="button"
                class="go-live-button print:hidden"
                on:click={goLiveWithRecipe}
                aria-label={liveAccess === 'non_member'
                  ? 'Go live with this recipe (Cook+)'
                  : 'Go live with this recipe'}
              >
                <BroadcastIcon size={18} weight="bold" />
                <span>Go live</span>
                {#if liveAccess === 'non_member'}<span class="go-live-cookplus">Cook+</span>{/if}
              </button>
            {/if}
            <SaveButton {event} size="md" variant="primary" />
          </div>
          {/if}
        </div>
      </div>
      <SensitiveCover event={isActualRecipe ? null : event}>
      <!-- Image carousel: same style as community feed for consistency -->
      {#if uniqueImages.length > 0}
        <div class="recipe-carousel-wrapper relative rounded-3xl overflow-hidden">
          <div
            bind:this={carouselEl}
            on:scroll={updateCarouselIndex}
            class="recipe-image-carousel flex overflow-x-auto overflow-y-hidden snap-x snap-mandatory -mx-1 scrollbar-hide"
            style="touch-action: pan-y pan-x; overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch;"
            role="region"
            aria-label="Recipe images"
          >
            {#each uniqueImages as image, i}
              {@const heroImg = heroFallbackUrls.has(image[1])
                ? { src: image[1], srcset: undefined, sizes: undefined }
                : responsiveImg(image[1], [480, 800, 1200], '(max-width: 768px) 100vw, 768px')}
              <div
                class="recipe-carousel-slide relative flex-shrink-0 w-full min-w-full snap-center flex items-center justify-center"
              >
                <button
                  on:click={() => openImageModal(image[1])}
                  class="block w-full cursor-pointer rounded-3xl overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                  type="button"
                  aria-label={imageAltByUrl.get(image[1]) || `View ${isActualRecipe ? 'recipe' : 'article'} image ${i + 1}`}
                >
                  <img
                    class="rounded-3xl aspect-video object-cover w-full"
                    src={heroImg.src}
                    srcset={heroImg.srcset}
                    sizes={heroImg.sizes}
                    alt={imageAltByUrl.get(image[1]) || `${isActualRecipe ? 'Recipe' : 'Article'} image ${i + 1}`}
                    loading={i === 0 ? 'eager' : 'lazy'}
                    fetchpriority={i === 0 ? 'high' : undefined}
                    decoding="async"
                    on:error={(e) => {
                      const img = e.currentTarget;
                      if (
                        img instanceof HTMLImageElement &&
                        retryOriginal(heroFallbackUrls, img.currentSrc || img.src, image[1])
                      ) {
                        heroFallbackUrls = new Set(heroFallbackUrls);
                      }
                    }}
                  />
                </button>
                {#if imageAltByUrl.get(image[1])}
                  <!-- Sibling of the image button: no nested controls -->
                  <button
                    type="button"
                    class="absolute bottom-3 left-3 z-10 px-2 py-0.5 rounded-md bg-black/60 hover:bg-black/90 text-white text-[0.6875rem] font-bold tracking-wide transition-colors"
                    aria-label="View image description"
                    on:click|stopPropagation={() => showImageAlt(image[1])}
                  >
                    ALT
                  </button>
                {/if}
              </div>
            {/each}
          </div>
          {#if uniqueImages.length > 1}
            <!-- Arrows: hidden on mobile, visible on sm+ (match community feed) -->
            <button
              type="button"
              on:click={(e) => {
                e.stopPropagation();
                carouselPrev();
              }}
              class="hidden sm:block absolute left-2 top-1/2 -translate-y-1/2 bg-black/50 hover:bg-black/70 text-white rounded-full p-2 transition-colors z-10"
              aria-label="Previous image"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M15 19l-7-7 7-7"
                />
              </svg>
            </button>
            <button
              type="button"
              on:click={(e) => {
                e.stopPropagation();
                carouselNext();
              }}
              class="hidden sm:block absolute right-2 top-1/2 -translate-y-1/2 bg-black/50 hover:bg-black/70 text-white rounded-full p-2 transition-colors z-10"
              aria-label="Next image"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M9 5l7 7-7 7"
                />
              </svg>
            </button>
            <!-- Slide counter (match community feed) -->
            <div
              class="absolute top-2 right-2 bg-black/50 text-white text-xs px-2 py-1 rounded z-10"
            >
              {carouselIndex + 1} / {uniqueImages.length}
            </div>
            <!-- Dot indicators: only when ≤5 images (match community feed) -->
            {#if uniqueImages.length <= 5}
              <div
                class="absolute bottom-2 left-1/2 -translate-x-1/2 flex space-x-1.5 z-10"
                aria-hidden="true"
              >
                {#each uniqueImages as _, i}
                  <button
                    type="button"
                    class="w-2 h-2 rounded-full transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-1 focus-visible:ring-offset-transparent {carouselIndex ===
                    i
                      ? 'bg-white'
                      : 'bg-white/50'}"
                    on:click={(e) => {
                      e.stopPropagation();
                      if (carouselEl) {
                        carouselEl.scrollTo({
                          left: carouselEl.clientWidth * i,
                          behavior: 'smooth'
                        });
                      }
                    }}
                    aria-label="Go to image {i + 1}"
                  />
                {/each}
              </div>
            {/if}
          {/if}
        </div>
      {/if}
      </SensitiveCover>
      <!-- Reactions and actions -->
      {#if !preview}
      <div class="flex flex-col gap-1 print:hidden -mt-2">
        <RecipeReactionPills {event} />
        <TopZappers {event} refreshKey={zapRefreshKey} />
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-4">
            <div class="post-action-btn">
              <TotalLikes {event} />
            </div>
            <div class="post-action-btn">
              {#key commentSub}
                <TotalComments {event} comments={shownComments} />
              {/key}
            </div>
            <div class="post-action-btn">
              <NoteRepost {event} />
            </div>
            <button
              class="post-action-btn {authorCanReceiveZaps
                ? isOwner
                  ? 'cursor-default'
                  : 'cursor-pointer'
                : 'cursor-not-allowed opacity-50'} {isZapping ? 'cursor-wait' : ''}"
              on:click={handleZapClick}
              disabled={!authorCanReceiveZaps || isOwner || isZapping || zapSuccess}
              title={isOwner
                ? "You can't zap your own recipe"
                : authorCanReceiveZaps
                  ? 'Zap this recipe'
                  : 'Author has no lightning address'}
            >
              {#if isZapping}
                <div class="flex gap-1.5 items-center text-primary">
                  <ZapIcon size={24} weight="fill" class="animate-spin" />
                </div>
              {:else if zapSuccess}
                <div class="flex gap-1.5 items-center text-yellow-500 font-medium">
                  <ZapIcon size={24} weight="fill" class="animate-pulse" />
                  +{zapSuccessAmount}
                </div>
              {:else}
                {#key zapRefreshKey}
                  <TotalZaps {event} />
                {/key}
              {/if}
            </button>
          </div>
          <div class="flex items-center gap-2">
          <!-- 3-dot menu for recipe actions -->
          <div class="relative">
            <button
              class="post-action-btn post-action-btn--icon cursor-pointer"
              on:click={() => (menuOpen = !menuOpen)}
              aria-label="Recipe options"
              title="Options"
            >
              <DotsThreeIcon size={24} weight="bold" class="text-caption" />
            </button>

            {#if menuOpen}
              <div
                use:clickOutside
                on:click_outside={() => (menuOpen = false)}
                class="absolute right-0 top-full mt-2 z-20 rounded-xl shadow-lg py-2 min-w-[200px]"
                style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
              >
                {#if isOwner && isActualRecipe}
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    style="color: var(--color-text-primary);"
                    on:click={handleEdit}
                    disabled={isEditingRecipe}
                  >
                    {#if isEditingRecipe}
                      <div class="animate-spin">
                        <PencilSimpleIcon size={18} />
                      </div>
                      Preparing...
                    {:else}
                      <PencilSimpleIcon size={18} />
                      Edit Recipe
                    {/if}
                  </button>
                {/if}
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={() => {
                    shareModal = true;
                    menuOpen = false;
                  }}
                >
                  <ShareIcon size={18} />
                  Share
                </button>
                {#if $userPublickey && isActualRecipe}
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                    style="color: var(--color-text-primary);"
                    on:click={() => {
                      groceryModal = true;
                      menuOpen = false;
                    }}
                  >
                    <ShoppingCartIcon size={20} />
                    Add to Grocery List
                  </button>
                {/if}
                {#if isActualRecipe}
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                    style="color: var(--color-text-primary);"
                    on:click={() => {
                      printModalOpen = true;
                      menuOpen = false;
                    }}
                  >
                    <PrinterIcon size={18} />
                    Print
                  </button>
                {/if}
                {#if isActualRecipe}
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                    style="color: var(--color-text-primary);"
                    on:click={() => {
                      menuOpen = false;
                      goto(`/boost?recipe=${computedNaddr}`);
                    }}
                  >
                    <ZapIcon size={18} />
                    Boost this recipe
                  </button>
                {/if}
                {#if !isOwner}
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                    style="color: var(--color-text-primary);"
                    on:click={() => {
                      reportOpen = true;
                      menuOpen = false;
                    }}
                  >
                    <FlagIcon size={18} />
                    Report {isActualRecipe ? 'Recipe' : 'Article'}
                  </button>
                {/if}
                <hr class="my-1 border-t" style="border-color: var(--color-input-border);" />
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={handleCopyId}
                >
                  {#if copiedId}
                    <CheckIcon size={18} class="text-green-500" weight="bold" />
                    Copied!
                  {:else}
                    <CopyIcon size={18} />
                    Copy {isActualRecipe ? 'Recipe' : 'Article'} ID
                  {/if}
                </button>
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={handleCopyLink}
                >
                  {#if copiedLink}
                    <CheckIcon size={18} class="text-green-500" weight="bold" />
                    Link Copied!
                  {:else}
                    <LinkIcon size={18} />
                    Copy Link
                  {/if}
                </button>
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={handleCopyNpub}
                >
                  {#if copiedNpub}
                    <CheckIcon size={18} class="text-green-500" weight="bold" />
                    Copied!
                  {:else}
                    <UserIcon size={18} />
                    Copy npub
                  {/if}
                </button>
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={handleCopyText}
                >
                  {#if copiedText}
                    <CheckIcon size={18} class="text-green-500" weight="bold" />
                    Copied!
                  {:else}
                    <TextAlignLeftIcon size={18} />
                    Copy Text
                  {/if}
                </button>
                <button
                  class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent-gray transition-colors"
                  style="color: var(--color-text-primary);"
                  on:click={handleCopyJson}
                >
                  {#if copiedJson}
                    <CheckIcon size={18} class="text-green-500" weight="bold" />
                    Copied!
                  {:else}
                    <BracketsCurlyIcon size={18} />
                    Copy JSON
                  {/if}
                </button>
                {#if isOwner}
                  <hr class="my-1 border-t" style="border-color: var(--color-input-border);" />
                  <button
                    class="w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-red-50 dark:hover:bg-red-950 transition-colors text-red-600 dark:text-red-400"
                    on:click={() => {
                      deleteConfirmOpen = true;
                      menuOpen = false;
                    }}
                  >
                    <TrashIcon size={18} />
                    Delete {isActualRecipe ? 'Recipe' : 'Article'}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
          </div>
        </div>
      </div>
      {/if}

      {#if plateable && platedRecipe && shownComments}
        <PlatedBy
          bind:this={platedRow}
          events={shownComments.events}
          eosed={shownComments.eosed}
          recipe={platedRecipe}
          {recipeTitle}
        />
      {/if}

      {#if !covered}
      <!-- Quick Overview Card -->
      <OverviewCard
        prepTime={recipeDetails.prepTime}
        cookTime={recipeDetails.cookTime}
        servings={recipeDetails.servings}
        scrollToDetails={() => {
          // Try to find Details section and scroll to it
          const detailsSection = markdownBeforeDirections.match(/## Details/i);
          if (detailsSection) {
            // Find the element in the rendered markdown (after prose processing)
            setTimeout(() => {
              const headings = document.querySelectorAll('article .prose h2');
              for (const heading of headings) {
                const text = heading.textContent?.trim().toLowerCase();
                if (text === 'details') {
                  heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  break;
                }
              }
            }, 100);
          }
        }}
        scrollToIngredients={() => {
          setTimeout(() => {
            const el = document.getElementById('ingredients-section');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 100);
        }}
      />

      <!-- Recipe Summary -->
      {#if event.tags.find((e) => e[0] === 'summary')?.[1]}
        <p class="text-lg text-caption leading-relaxed whitespace-pre-line">
          {event.tags.find((e) => e[0] === 'summary')?.[1]}
        </p>
      {/if}

      <!-- Nourish Section — recipe intelligence, part of the recipe body -->
      {#if isActualRecipe && !preview}
        <div class="nourish-section print:hidden">
          {#if nourishPreviewScore !== null}
            <NourishPill
              overall={nourishPreviewScore}
              gut={nourishGut}
              protein={nourishProtein}
              realFood={nourishRealFood}
              onClick={() => { nourishModalOpen = true; }}
            />
          {:else}
            <button
              class="nourish-empty-prompt"
              on:click={() => { nourishModalOpen = true; }}
            >
              <LeafIcon size={16} weight="regular" />
              <span>Nourish — explore this recipe's profile</span>
            </button>
          {/if}
        </div>
      {/if}

      <!-- Content before Directions -->
      {#if markdownBeforeDirections}
        <div class="prose" use:proseImageLightbox={openImageModal}>
          {#if translating}
            {#await translate($translateOption, parsedBeforeDirections)}
              ...
            {:then result}
              {#if result !== ''}
                {#if result.from.language.iso === $translateOption.lang}
                  {@html parsedBeforeDirections}
                {:else}
                  <hr />
                  <p class="font-medium">
                    Warning: The contents below are translated from <code
                      >{result.from.language.iso}</code
                    >
                    to
                    <code>{$translateOption.lang}</code>
                    <a class="block" href="/settings">open translation setttings</a>
                  </p>
                  <hr />
                  {@html sanitizeHTML(result.text)}
                {/if}
              {/if}
            {:catch err}
              <p class="font-medium">
                Error loading translation. Error Message: <code>{err}</code>
                <a class="block" href="/settings">open translation setttings</a>
              </p>
            {/await}
          {:else}
            {@html parsedBeforeDirections}
          {/if}
        </div>
      {/if}

      <!-- Ingredients with checkboxes — persisted per recipe so checks
           survive reloads while cooking -->
      {#if canCookWithSousChef || canAskCheffy}
        <div class="flex flex-wrap items-center gap-2.5 print:hidden">
          {#if canCookWithSousChef}
            <button
              type="button"
              class="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-full text-sm font-semibold bg-action text-on-action hover:bg-action-hover transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
              on:click={cookWithSousChef}
              data-testid="cook-with-souschef"
            >
              <CookingPotIcon size={18} />
              Cook with Sous Chef
            </button>
          {/if}
          {#if canAskCheffy}
            <button
              type="button"
              class="ask-cheffy-btn"
              on:click={askCheffyAboutRecipe}
              aria-label={`Ask Cheffy about ${recipeTitle}`}
              data-testid="recipe-ask-cheffy"
            >
              <CheffyIcon size={18} mono />
              <span>Ask Cheffy</span>
            </button>
          {/if}
        </div>
      {/if}

      {#if ingredients.length > 0}
        <Ingredients
          parts={ingredients}
          recipeId={preview ? '' : event.id}
          bind:scale={ingredientScale}
        />
      {/if}

      <!-- Directions with checkboxes -->
      {#if directionsPhases.length > 0}
        <DirectionsPhases phases={directionsPhases} recipeId={preview ? '' : event.id} />
      {/if}

      <!-- Content after Directions -->
      {#if markdownAfterDirections}
        <div class="prose" use:proseImageLightbox={openImageModal}>
          {#if translating}
            {#await translate($translateOption, parsedAfterDirections)}
              ...
            {:then result}
              {#if result !== ''}
                {#if result.from.language.iso === $translateOption.lang}
                  {@html parsedAfterDirections}
                {:else}
                  <hr />
                  <p class="font-medium">
                    Warning: The contents below are translated from <code
                      >{result.from.language.iso}</code
                    >
                    to
                    <code>{$translateOption.lang}</code>
                    <a class="block" href="/settings">open translation setttings</a>
                  </p>
                  <hr />
                  {@html sanitizeHTML(result.text)}
                {/if}
              {/if}
            {:catch err}
              <p class="font-medium">
                Error loading translation. Error Message: <code>{err}</code>
                <a class="block" href="/settings">open translation setttings</a>
              </p>
            {/await}
          {:else}
            {@html parsedAfterDirections}
          {/if}
        </div>
      {/if}
      {/if}
      {#if plateable}
        <PlateItPrompt recipeEvent={event} onPosted={handlePlated} />
      {/if}
      {#if !preview}
        {#key commentSub}
          <CommentThread variant="recipe" {event} subscription={shownComments} />
        {/key}
      {/if}
    </div>

    {#if imageModalOpen}
      <MediaLightbox
        images={lightboxImages}
        bind:index={selectedImageIndex}
        onClose={closeImageModal}
        ariaLabel={isActualRecipe ? 'Recipe images' : 'Article images'}
      />
    {/if}
  {:else}
    Loading...
  {/if}
</article>

<style>
  .ask-cheffy-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 44px;
    padding: 0 1rem;
    border-radius: 9999px;
    border: 1.5px solid var(--color-caption);
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    transition: background-color 140ms ease;
  }
  .ask-cheffy-btn:hover {
    background-color: var(--color-hover-bg);
  }
  .ask-cheffy-btn:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  /* Check 13: shift/constrain the reading column on ≥1280px ONLY while
     Cheffy is open with a recipe attached so Cheffy never covers text. */
  @media (min-width: 1280px) {
    article.cheffy-recipe-docked {
      max-width: min(760px, calc(100% - 424px));
    }
  }

  /* Alt-description modal header kicker — quiet all-caps label instead
     of a page-level heading; the alt text itself is the content. Flex
     (block-level inside the h2) so the label escapes the h2's 18px
     line-box strut and centers itself in the same 32px box as the
     close button. */
  .alt-dialog-title {
    display: flex;
    align-items: center;
    min-height: 2rem;
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-caption);
  }

  /* Nourish section — sits in recipe body between summary and ingredients */
  .nourish-section {
    padding: 0.5rem 0;
  }

  /* Empty state — subtle prompt for un-analyzed recipes */
  .nourish-empty-prompt {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.375rem 0.75rem;
    border-radius: 9999px;
    border: 1px dashed var(--color-input-border, rgba(255, 255, 255, 0.1));
    background: transparent;
    color: var(--color-text-secondary);
    opacity: 0.5;
    font-size: 0.75rem;
    font-family: inherit;
    cursor: pointer;
    transition: opacity 150ms, border-color 150ms, color 150ms;
  }
  .nourish-empty-prompt:hover {
    opacity: 1;
    border-color: color-mix(in srgb, var(--color-nourish) 35%, transparent);
    color: var(--color-nourish);
  }
  .nourish-empty-prompt:focus-visible {
    opacity: 1;
    outline: 2px solid var(--color-nourish);
    outline-offset: 2px;
  }

  /* Dark mode support for prose content */
  :global(.prose) {
    color: var(--color-text-primary);
  }

  :global(.prose h1),
  :global(.prose h2),
  :global(.prose h3),
  :global(.prose h4),
  :global(.prose h5),
  :global(.prose h6) {
    color: var(--color-text-primary);
  }

  :global(.prose p),
  :global(.prose li),
  :global(.prose td),
  :global(.prose th) {
    color: var(--color-text-primary);
  }

  :global(.prose strong) {
    color: var(--color-text-primary);
  }

  :global(.prose code) {
    color: var(--color-text-primary);
    background-color: var(--color-input-bg);
  }

  :global(.prose pre) {
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }

  :global(.prose blockquote) {
    color: var(--color-text-secondary);
    border-left-color: var(--color-input-border);
  }

  :global(.prose hr) {
    border-color: var(--color-input-border);
  }

  :global(.prose a) {
    color: var(--color-primary);
  }

  :global(.prose table) {
    color: var(--color-text-primary);
  }

  :global(.prose thead) {
    border-bottom-color: var(--color-input-border);
  }

  :global(.prose tbody tr) {
    border-bottom-color: var(--color-input-border);
  }

  /* Inline YouTube embeds inside rendered markdown */
  :global(.prose .youtube-embed) {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    margin: 1.25rem 0;
    border-radius: 0.5rem;
    overflow: hidden;
    background: #000;
  }

  :global(.prose .youtube-embed iframe) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
  }

  /* Hashtag pills inside rendered markdown */
  :global(.prose a.hashtag-link) {
    color: var(--color-primary);
    text-decoration: none;
  }

  :global(.prose a.hashtag-link:hover) {
    text-decoration: underline;
  }

  /* Recipe image carousel: horizontal scroll, one image at a time */
  .recipe-image-carousel {
    scroll-behavior: smooth;
    -webkit-overflow-scrolling: touch;
  }
  .recipe-image-carousel::-webkit-scrollbar {
    display: none;
  }
  .recipe-carousel-slide {
    scroll-snap-align: start;
    scroll-snap-stop: always;
  }

  .go-live-button {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-height: 2.5rem;
    padding: 0 0.9rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 600;
    white-space: nowrap;
    color: var(--color-text-primary);
    background: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
  }
  .go-live-button:hover {
    background: var(--color-hover-bg);
  }
  .go-live-cookplus {
    padding: 0.05rem 0.4rem;
    border-radius: 9999px;
    font-size: 0.6875rem;
    font-weight: 700;
    color: var(--color-on-action);
    background: var(--color-action);
  }
  /* On a phone the label stays (an icon alone did not read as Go live);
     the button is tightened instead so the author's name keeps room. */
  @media (max-width: 480px) {
    .go-live-button {
      gap: 0.25rem;
      padding: 0 0.6rem;
      font-size: 0.8125rem;
    }
  }
</style>
