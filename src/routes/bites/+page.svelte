<script lang="ts">
  /**
   * /bites: short cooking clips, newest first, one to a slide. Which clips
   * qualify and where they are read from is docs/bites-contract.md.
   *
   * Every slide is as tall as the scroller, so the clip in view is
   * scrollTop / height. When the list changes above it (a broken clip leaves,
   * a slow relay adds one), the scroller moves with it: the clip being watched
   * stays where it is.
   */
  import { onDestroy, onMount, tick } from 'svelte';
  import { page } from '$app/stores';
  import { replaceState } from '$app/navigation';
  import { userPublickey } from '$lib/nostr';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { muteListStore } from '$lib/muteListStore';
  import { isEventMutedBy } from '$lib/muteFilter';
  import { setBottomDockClaim } from '$lib/stores/bottomDock';
  import { hiddenListChanges } from '$lib/blockedAccounts';
  import { hiddenListReady } from '$lib/hiddenListClient';
  import { BitesFeed, type Bite, type BitesState } from '$lib/bites/feed';
  import { oneTapIsEnough } from '$lib/bites/playOn';
  import { biteHref } from '$lib/bites/links';
  import {
    bitePosting,
    isPosting,
    openBiteComposer,
    savedBiteDraft
  } from '$lib/bites/composerStore';
  import { mobileNavOpen } from '$lib/stores/mobileNav';
  import ListIcon from 'phosphor-svelte/lib/List';
  import VideoCameraIcon from 'phosphor-svelte/lib/VideoCamera';
  import Button from '../../components/Button.svelte';
  import FreshReportModal from '../../components/FreshReportModal.svelte';
  import PanLoader from '../../components/PanLoader.svelte';
  import BiteDeleteModal from '../../components/bites/BiteDeleteModal.svelte';
  import BiteCard from '../../components/bites/BiteCard.svelte';
  import { copyToClipboard, getSiteOrigin } from '$lib/utils/share';
  import { reportedPosts } from '$lib/deletedPosts';
  import { showToast } from '$lib/toast';

  const AHEAD = 5;

  let feed: BitesFeed | null = null;
  let gone = false;
  let state: BitesState = { bites: [], loading: true, done: false, answered: false };
  /** Unplayable, reported or deleted: left out until the page is reloaded. */
  let dropped = new Set<string>();
  let shown: Bite[] = [];
  let index = 0;
  /** The list changed and the scroller is about to follow. */
  let moving = false;
  /** How far past the clip in view the viewer has swiped. */
  let between = 0;
  /** The scroller's height when it last stood on `index`. */
  let slideHeight = 0;
  let frame: DOMRectReadOnly | null = null;
  let scroller: HTMLElement | null = null;
  let muted = true;
  /** The viewer tapped a clip since the page opened. */
  let tapped = false;
  /** Reported since the page opened. `$reportedPosts` has only some reports. */
  let reported = false;
  let online = true;
  let pageVisible = true;
  let reducedMotion = false;
  let reportOpen = false;
  let reporting: Bite | null = null;
  let deleteOpen = false;
  let deleting: Bite | null = null;

  $: muteList = $userPublickey ? $muteListStore.muteList : null;
  $: wanted = state.bites.filter(
    (b) =>
      !dropped.has(b.key) &&
      !$reportedPosts.has(b.event.id) &&
      !isEventMutedBy(muteList, {
        ...b.event,
        // The title is what a viewer reads, so word mutes cover it too.
        content: `${b.event.tags.find((t) => t[0] === 'title')?.[1] ?? ''}\n${b.event.content}`
      })
  );
  $: playOn =
    tapped &&
    !reducedMotion &&
    oneTapIsEnough({
      signedIn: !!$userPublickey,
      mutes: $muteListStore,
      reported: reported || $reportedPosts.size > 0,
      ownerOnly: wanted.some((b) => b.ownerOnly)
    });
  $: void show(wanted);
  $: if (feed && !state.loading && !state.done && shown.length - index < AHEAD) feed.more(AHEAD);

  async function show(next: Bite[]) {
    const previous = shown;
    const height = scroller?.clientHeight ?? 0;
    // The scroller hasn't caught up with the last change yet: go by `index`.
    if (!moving) {
      const top = height && scroller ? scroller.scrollTop : 0;
      index = height ? Math.round(top / height) : 0;
      between = top - index * height;
    }
    const from = index;
    const at = new Map(next.map((b, i) => [b.key, i]));
    // Stay on the clip in view. If it left, go to the one that takes its place:
    // the next one still there, or whatever follows the last one before it.
    const here = previous.slice(from).find((b) => at.has(b.key));
    const before = previous.slice(0, from).findLast((b) => at.has(b.key));
    const to = here ? at.get(here.key)! : before ? at.get(before.key)! + 1 : 0;
    shown = next;
    index = to;
    moving = true;
    await tick();
    // `shown` may have changed again while waiting.
    if (shown !== next) return;
    moving = false;
    // From the last slide too: the browser would stay snapped to it, and new
    // clips go in front. Otherwise leave it alone, or it would stop a swipe.
    if (scroller && height && (to !== from || from >= previous.length))
      scroller.scrollTop = to * height + between;
  }

  function onScroll() {
    // After a resize the scroller is between clips: see `resized`.
    if (!moving && scroller?.clientHeight && scroller.clientHeight === slideHeight)
      index = Math.round(scroller.scrollTop / slideHeight);
  }

  /** The phone turned, or a browser bar came or went: stay on the same clip. */
  function resized(height: number) {
    if (!scroller || !height) return;
    slideHeight = scroller.clientHeight;
    scroller.scrollTop = index * slideHeight;
  }
  $: resized(frame?.height ?? 0);

  function step(by: number) {
    scroller?.scrollTo({
      top: (index + by) * scroller.clientHeight,
      behavior: reducedMotion ? 'auto' : 'smooth'
    });
  }
  function onKeydown(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest('input, textarea, dialog')) return;
    if (event.key === 'ArrowDown' || event.key === 'PageDown') step(1);
    else if (event.key === 'ArrowUp' || event.key === 'PageUp') step(-1);
    else return;
    event.preventDefault();
  }

  function drop(bite: Bite) {
    dropped = dropped.add(bite.key);
  }

  function load() {
    feed?.stop();
    state = { bites: [], loading: true, done: false, answered: false };
    dropped = new Set();
    feed = new BitesFeed({ onChange: (s) => (state = s) });
    void feed.more(AHEAD);
  }

  function cameOnline() {
    online = true;
    if (!state.answered) load();
  }

  async function report(bite: Bite) {
    if (!(await requireAuth({ kind: 'post', reason: 'Sign in to report this' }))) return;
    reporting = bite;
    reportOpen = true;
  }

  async function copyLink(bite: Bite) {
    if (await copyToClipboard(`${getSiteOrigin()}${biteHref(bite.event, bite.relays)}`))
      showToast('success', 'Link copied');
  }

  onMount(() => {
    online = navigator.onLine;
    reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setBottomDockClaim('bites', true);
    void hiddenListReady().then(() => {
      if (!gone && !feed) load();
    });
    if ($page.url.searchParams.has('post')) {
      replaceState('/bites', {});
      void openBiteComposer();
    }
    // Also when someone signs in here.
    return userPublickey.subscribe((pubkey) => {
      if (pubkey) void muteListStore.load();
    });
  });
  // A clip hidden for everyone goes, and one brought back returns.
  const unhook = hiddenListChanges.subscribe(() => feed?.recheck());
  onDestroy(() => {
    gone = true;
    unhook();
    feed?.stop();
    setBottomDockClaim('bites', false);
  });

  // The one being posted is saved too, but there's nothing to finish.
  $: unfinished = $savedBiteDraft && !isPosting($bitePosting);
  $: postLabel = unfinished ? 'Finish your Bite' : 'Post a Bite';
  $: ended = state.done && !state.loading;
  $: unreachable = ended && !state.answered;
</script>

<svelte:head>
  <title>Bites · Zap Cooking</title>
  <meta name="description" content="Short cooking videos from the Zap Cooking community." />
</svelte:head>

<svelte:window on:online={cameOnline} on:offline={() => (online = false)} on:keydown={onKeydown} />
<svelte:document on:visibilitychange={() => (pageVisible = !document.hidden)} />

<div class="bites-page">
  <header>
    <button
      type="button"
      class="round"
      aria-label="Open navigation menu"
      on:click={() => mobileNavOpen.set(true)}
    >
      <ListIcon size={24} weight="bold" />
    </button>
    <h1>Bites</h1>
    <button type="button" class="round" aria-label={postLabel} on:click={openBiteComposer}>
      <VideoCameraIcon size={24} weight="bold" />
      {#if unfinished}<span class="dot"></span>{/if}
    </button>
    <Button class="bites-post !py-2 text-sm" on:click={openBiteComposer}>{postLabel}</Button>
  </header>

  {#if !online}
    <p class="offline" role="status">
      You're offline. Bites will load when you're connected again.
    </p>
  {/if}

  <div
    class="scroller"
    bind:this={scroller}
    bind:contentRect={frame}
    on:scroll={onScroll}
    data-testid="bites-feed"
  >
    {#each shown as bite, i (bite.key)}
      <div class="slide">
        <BiteCard
          {bite}
          active={i === index && pageVisible}
          load={i === index || i === index + 1}
          {muted}
          {playOn}
          on:tapped={() => (tapped = true)}
          on:unplayable={() => drop(bite)}
          on:mutedByBrowser={() => (muted = true)}
          on:sound={() => (muted = !muted)}
          on:report={() => report(bite)}
          on:delete={() => {
            deleting = bite;
            deleteOpen = true;
          }}
          on:share={() => copyLink(bite)}
        />
      </div>
    {/each}
    <div class="slide message" aria-live="polite">
      {#if !ended}
        {#if online || shown.length}<PanLoader />{/if}
      {:else if unreachable}
        <p>We couldn't load Bites. Check your connection and try again.</p>
        <Button on:click={load}>Try again</Button>
      {:else}
        <p>
          {state.bites.length
            ? "You've seen all the Bites for now."
            : 'No Bites yet. Post the first one.'}
        </p>
        <Button on:click={openBiteComposer}>Post a Bite</Button>
      {/if}
    </div>
  </div>
</div>

<FreshReportModal
  bind:open={reportOpen}
  post={reporting?.event ?? null}
  on:reported={() => {
    reported = true;
    if (reporting) drop(reporting);
  }}
/>
<BiteDeleteModal
  bind:open={deleteOpen}
  clip={deleting?.event ?? null}
  relays={deleting?.relays}
  on:deleted={({ detail }) => (dropped = new Set([...dropped, ...detail.keys]))}
/>

<style>
  .bites-page {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    /* The page's own padding is 0.75rem above. */
    height: calc(100dvh - var(--header-h) - 1.5rem);
    min-height: 24rem;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    max-width: 30rem;
    margin: 0 auto;
  }
  h1 {
    font-size: 1.375rem;
    font-weight: 700;
    color: var(--color-text-primary);
  }
  .round {
    display: none;
  }
  .offline {
    max-width: 30rem;
    margin: 0 auto;
    font-size: 0.875rem;
    color: var(--color-text-secondary);
  }
  .scroller {
    flex: 1;
    min-height: 0;
    /* The shape of a phone clip, so one has no bars beside it. */
    aspect-ratio: 9 / 16;
    max-width: 100%;
    margin: 0 auto;
    overflow-y: auto;
    overscroll-behavior: contain;
    scroll-snap-type: y mandatory;
    scrollbar-width: none;
    border-radius: 1rem;
    background: var(--color-bg-secondary);
    /* The page does the anchoring (see `show`). */
    overflow-anchor: none;
  }
  .scroller::-webkit-scrollbar {
    display: none;
  }
  .slide {
    height: 100%;
    scroll-snap-align: start;
    scroll-snap-stop: always;
  }
  .message {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    padding: 1.5rem;
    text-align: center;
    color: var(--color-text-primary);
  }

  /* On a phone (wherever the bottom bar shows) the clip is the page: the root
     layout hides the site header here, and the controls lie over the video. */
  @media (max-width: 1023px) {
    .bites-page {
      position: fixed;
      inset: 0 0 var(--bottom-nav-height, 0px);
      height: auto;
      min-height: 0;
      background: #000;
      color: #fff;
    }
    /* iPhone Safari colours its own bars from these. */
    :global(html:has(.bites-page)),
    :global(html:has(.bites-page) body) {
      background: #000;
    }
    header,
    .offline {
      position: absolute;
      z-index: 1;
      top: calc(env(safe-area-inset-top, 0px) + 0.75rem);
      /* Its own layer, or iPhone Safari paints a playing video over it. */
      transform: translateZ(0);
    }
    header {
      left: 0;
      max-width: none;
      padding: 0 calc(env(safe-area-inset-right, 0px) + 0.875rem) 0
        calc(env(safe-area-inset-left, 0px) + 0.875rem);
      pointer-events: none;
    }
    h1 {
      position: absolute;
      clip-path: inset(50%);
    }
    header :global(.bites-post) {
      display: none;
    }
    .round {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 2.75rem;
      height: 2.75rem;
      border-radius: 9999px;
      color: #fff;
      background: rgba(0, 0, 0, 0.6);
      pointer-events: auto;
    }
    .dot {
      position: absolute;
      top: 0.125rem;
      right: 0.125rem;
      width: 0.75rem;
      height: 0.75rem;
      border: 2px solid #000;
      border-radius: 9999px;
      background: var(--color-action);
    }
    .offline {
      inset-inline: 4.5rem;
      margin: 0;
      padding: 0.5rem 0.75rem;
      border-radius: 0.75rem;
      text-align: center;
      color: #fff;
      background: rgba(0, 0, 0, 0.75);
    }
    .scroller {
      aspect-ratio: auto;
      width: 100%;
      border-radius: 0;
      background: #000;
    }
    .message {
      color: inherit;
    }
  }
</style>
