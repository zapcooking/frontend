<script lang="ts">
  /** One clip in the /bites feed, filling its slide. */
  import { createEventDispatcher } from 'svelte';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import FlagIcon from 'phosphor-svelte/lib/Flag';
  import SpeakerHighIcon from 'phosphor-svelte/lib/SpeakerHigh';
  import SpeakerSlashIcon from 'phosphor-svelte/lib/SpeakerSlash';
  import { ndk, userPublickey } from '$lib/nostr';
  import { nameLabelFor, profileFor } from '$lib/profileStore';
  import { parseVideoEvent } from '$lib/nip71';
  import { biteHref } from '$lib/bites/links';
  import type { Bite } from '$lib/bites/feed';
  import Avatar from '../Avatar.svelte';
  import CustomName from '../CustomName.svelte';
  import PostActionsMenu from '../PostActionsMenu.svelte';
  import VideoPlayer from '../VideoPlayer.svelte';
  import BiteRecipeLink from './BiteRecipeLink.svelte';
  import BiteShareButton from './BiteShareButton.svelte';

  export let bite: Bite;
  export let active = false;
  /** Attach the video: this clip, or the next one. */
  export let load = false;
  export let muted = true;
  export let holdAutoplay = false;

  const dispatch = createEventDispatcher<{
    unplayable: void;
    mutedByBrowser: void;
    sound: void;
    report: void;
  }>();

  let expanded = false;
  let captionEl: HTMLElement | null = null;
  let clipped = false;

  $: event = new NDKEvent($ndk, bite.event);
  $: pubkey = bite.event.pubkey;
  $: meta = parseVideoEvent(bite.event);
  $: title = meta?.title?.trim() ?? '';
  $: caption = bite.event.content.trim();
  $: path = biteHref(bite.event, bite.relays);
  $: profile = profileFor(pubkey);
  $: label = nameLabelFor(pubkey, $profile);
  $: creator = 'text' in label ? label.text : '';
  $: if (!active) expanded = false;
  $: if (captionEl && active && !expanded)
    clipped = captionEl.scrollHeight > captionEl.clientHeight + 1;
</script>

<article class="bite" aria-label={title || `Video by ${creator}`} data-testid="bite">
  {#if load}
    <VideoPlayer {event} feed {active} {muted} {holdAutoplay} on:unplayable on:mutedByBrowser />
  {:else if meta?.poster}
    <img class="poster" src={meta.poster} alt="" loading="lazy" />
  {/if}

  <div class="top">
    <div class="menu">
      <PostActionsMenu {event} on:share>
        <svelte:fragment slot="extra" let:close>
          {#if $userPublickey !== pubkey}
            <button
              type="button"
              class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2"
              style="color: var(--color-text-primary);"
              on:click={() => {
                close();
                dispatch('report');
              }}
            >
              <FlagIcon size={16} class="text-caption" />
              <span>Report</span>
            </button>
          {/if}
        </svelte:fragment>
      </PostActionsMenu>
    </div>
  </div>

  <div class="bottom">
    <div class="words">
      <a class="creator" href="/user/{nip19.npubEncode(pubkey)}" tabindex={active ? 0 : -1}>
        <Avatar {pubkey} size={36} interactive={false} />
        <CustomName {pubkey} interactive={false} />
      </a>
      {#if title}<h2>{title}</h2>{/if}
      {#if caption}
        <p class="caption" class:expanded class:lead={!title} bind:this={captionEl}>{caption}</p>
        {#if clipped || expanded}
          <button type="button" class="more" on:click={() => (expanded = !expanded)}>
            {expanded ? 'less' : 'more'}
          </button>
        {/if}
      {/if}
      <div class="recipe"><BiteRecipeLink tags={bite.event.tags} {active} /></div>
    </div>
    <div class="buttons">
      <button
        type="button"
        class="round"
        aria-label={muted ? 'Turn sound on' : 'Turn sound off'}
        on:click={() => dispatch('sound')}
      >
        {#if muted}<SpeakerSlashIcon size={22} weight="bold" />
        {:else}<SpeakerHighIcon size={22} weight="bold" />{/if}
      </button>
      <BiteShareButton {path} {title} class="bite-round" />
    </div>
  </div>
</article>

<style>
  .bite {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #000;
    color: #fff;
  }
  .poster {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .top {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    z-index: 2;
  }
  .menu {
    border-radius: 9999px;
    background: var(--color-bg-secondary);
  }
  .bottom {
    position: absolute;
    inset: auto 0 0;
    z-index: 1;
    display: flex;
    align-items: flex-end;
    gap: 0.75rem;
    padding: 4rem 0.875rem 1rem;
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.75));
    /* Taps between the controls reach the video. */
    pointer-events: none;
  }
  .bottom :global(a),
  .bottom button,
  .bottom :global(button),
  .caption.expanded {
    pointer-events: auto;
  }
  .words {
    flex: 1;
    min-width: 0;
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.6);
  }
  .creator {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    max-width: 100%;
    font-size: 0.9375rem;
    font-weight: 600;
  }
  h2 {
    color: inherit;
    margin-top: 0.5rem;
    font-size: 1.0625rem;
    font-weight: 600;
    line-height: 1.3;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .caption {
    margin-top: 0.25rem;
    font-size: 0.875rem;
    line-height: 1.4;
    white-space: pre-line;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .caption.lead {
    font-size: 1rem;
  }
  .caption.expanded {
    display: block;
    max-height: 35dvh;
    overflow-y: auto;
  }
  .more {
    padding: 0.25rem 0.5rem 0.25rem 0;
    font-size: 0.875rem;
    font-weight: 600;
  }
  .recipe:not(:empty) {
    margin-top: 0.625rem;
    text-shadow: none;
  }
  .buttons {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .round,
  .buttons :global(.bite-round) {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
    color: #fff;
    background: rgba(0, 0, 0, 0.55);
  }
</style>
