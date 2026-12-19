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
  import { BitesFeed, type Bite, type BitesState } from '$lib/bites/feed';
  import { biteHref } from '$lib/bites/links';
  import { openBiteComposer, savedBiteDraft } from '$lib/bites/composerStore';
  import Button from '../../components/Button.svelte';
  import FreshReportModal from '../../components/FreshReportModal.svelte';
  import PanLoader from '../../components/PanLoader.svelte';
  import BiteCard from '../../components/bites/BiteCard.svelte';
  import { copyToClipboard, getSiteOrigin } from '$lib/utils/share';
  import { showToast } from '$lib/toast';

  const AHEAD = 5;

  let feed: BitesFeed | null = null;
  let state: BitesState = { bites: [], loading: true, done: false, answered: false };
  /** Unplayable or reported: left out until the page is reloaded. */
  let dropped = new Set<string>();
  let shown: Bite[] = [];
  let index = 0;
  /** The list changed and the scroller is about to follow. */
  let moving = false;
  /** How far past the clip in view the viewer has swiped. */
  let between = 0;
  let scroller: HTMLElement | null = null;
  let muted = true;
  let online = true;
  let pageVisible = true;
  let reducedMotion = false;
  let reportOpen = false;
  let reporting: Bite | null = null;

  $: muteList = $userPublickey ? $muteListStore.muteList : null;
  $: wanted = state.bites.filter(
    (b) =>
      !dropped.has(b.key) &&
      !isEventMutedBy(muteList, {
        ...b.event,
        // The title is what a viewer reads, so word mutes cover it too.
        content: `${b.event.tags.find((t) => t[0] === 'title')?.[1] ?? ''}\n${b.event.content}`
      })
  );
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
    if (!moving && scroller?.clientHeight)
      index = Math.round(scroller.scrollTop / scroller.clientHeight);
  }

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
    if ($userPublickey) void muteListStore.load();
    load();
    if ($page.url.searchParams.has('post')) {
      replaceState('/bites', {});
      void openBiteComposer();
    }
  });
  onDestroy(() => {
    feed?.stop();
    setBottomDockClaim('bites', false);
  });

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
    <h1>Bites</h1>
    <Button class="!py-2 text-sm" on:click={openBiteComposer}>
      {$savedBiteDraft ? 'Finish your Bite' : 'Post a Bite'}
    </Button>
  </header>

  {#if !online}
    <p class="offline" role="status">
      You're offline. Bites will load when you're connected again.
    </p>
  {/if}

  <div class="scroller" bind:this={scroller} on:scroll={onScroll} data-testid="bites-feed">
    {#each shown as bite, i (bite.key)}
      <div class="slide">
        <BiteCard
          {bite}
          active={i === index && pageVisible}
          load={i === index || i === index + 1}
          {muted}
          holdAutoplay={reducedMotion}
          on:unplayable={() => drop(bite)}
          on:mutedByBrowser={() => (muted = true)}
          on:sound={() => (muted = !muted)}
          on:report={() => report(bite)}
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
  on:reported={() => reporting && drop(reporting)}
/>

<style>
  .bites-page {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    /* The page's own padding (0.75rem above) and the phone's bottom bar. */
    height: calc(100dvh - var(--header-h) - 1.5rem - var(--bottom-nav-height, 0px));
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
  .offline {
    max-width: 30rem;
    margin: 0 auto;
    font-size: 0.875rem;
    color: var(--color-text-secondary);
  }
  .scroller {
    flex: 1;
    min-height: 0;
    width: 100%;
    max-width: 30rem;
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
</style>
