<script lang="ts">
  /** One clip in the /bites feed, filling its slide. */
  import { createEventDispatcher } from 'svelte';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import FlagIcon from 'phosphor-svelte/lib/Flag';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import SpeakerHighIcon from 'phosphor-svelte/lib/SpeakerHigh';
  import SpeakerSlashIcon from 'phosphor-svelte/lib/SpeakerSlash';
  import { ndk, userPublickey } from '$lib/nostr';
  import { nameLabelFor, profileFor } from '$lib/profileStore';
  import { parseVideoEvent } from '$lib/nip71';
  import { biteHref } from '$lib/bites/links';
  import { fillsFrame, titleToShow } from '$lib/bites/rules';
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
  /** Start without a tap when it comes into view. */
  export let playOn = false;

  const dispatch = createEventDispatcher<{
    unplayable: void;
    mutedByBrowser: void;
    tapped: void;
    sound: void;
    report: void;
    delete: void;
  }>();

  let expanded = false;
  let captionEl: HTMLElement | null = null;
  let clipped = false;
  let frame: DOMRectReadOnly | null = null;
  /** From the video itself. Until it loads, the event's word for it. */
  let size: { width: number; height: number } | null = null;

  $: event = new NDKEvent($ndk, bite.event);
  $: pubkey = bite.event.pubkey;
  $: meta = parseVideoEvent(bite.event);
  $: crop = fillsFrame(
    size ?? (meta?.dim ? { width: meta.dim.w, height: meta.dim.h } : null),
    frame
  );
  $: title = meta?.title?.trim() ?? '';
  $: caption = bite.event.content.trim();
  $: heading = titleToShow(title, caption);
  $: path = biteHref(bite.event, bite.relays);
  $: profile = profileFor(pubkey);
  $: label = nameLabelFor(pubkey, $profile);
  $: creator = 'text' in label ? label.text : '';
  $: if (!active) expanded = false;
  $: if (captionEl && active && !expanded)
    clipped = captionEl.scrollHeight > captionEl.clientHeight + 1;
</script>

<article
  class="bite"
  aria-label={title || `Video by ${creator}`}
  data-testid="bite"
  bind:contentRect={frame}
>
  {#if load}
    <VideoPlayer
      {event}
      feed
      {active}
      {muted}
      {playOn}
      {crop}
      on:size={(e) => (size = e.detail)}
      on:unplayable
      on:mutedByBrowser
      on:tapped
    />
  {:else if meta?.poster}
    <img class="poster" class:crop src={meta.poster} alt="" loading="lazy" />
  {/if}

  <div class="bottom">
    <div class="words">
      <a class="creator" href="/user/{nip19.npubEncode(pubkey)}" tabindex={active ? 0 : -1}>
        <Avatar {pubkey} size={36} interactive={false} />
        <CustomName {pubkey} interactive={false} />
      </a>
      {#if heading}<h2>{heading}</h2>{/if}
      {#if caption}
        <p class="caption" class:expanded class:lead={!heading} bind:this={captionEl}>{caption}</p>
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
      <div class="menu">
        <PostActionsMenu {event} up canReport={false} on:share>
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
            {:else}
              <button
                type="button"
                class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2 text-red-500"
                on:click={() => {
                  close();
                  dispatch('delete');
                }}
              >
                <TrashIcon size={16} />
                <span>Delete</span>
              </button>
            {/if}
          </svelte:fragment>
        </PostActionsMenu>
      </div>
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
  .poster.crop {
    object-fit: cover;
  }
  .bottom {
    position: absolute;
    inset: auto 0 0;
    z-index: 1;
    display: flex;
    align-items: flex-end;
    gap: 0.75rem;
    padding: 4rem calc(env(safe-area-inset-right, 0px) + 0.875rem) 1rem
      calc(env(safe-area-inset-left, 0px) + 0.875rem);
    /* Dark enough behind the words for white text over a white plate. */
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.6) 4rem, rgba(0, 0, 0, 0.8));
    /* Its own layer, or iPhone Safari paints a playing video over it. */
    transform: translateZ(0);
    /* Taps between the controls reach the video. */
    pointer-events: none;
  }
  .bottom :global(a),
  .bottom button,
  .bottom :global(button),
  .menu,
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
    min-height: 2.75rem;
    max-width: 100%;
    font-size: 0.9375rem;
    font-weight: 600;
  }
  h2 {
    color: inherit;
    margin-top: 0.25rem;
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
    min-width: 2.75rem;
    min-height: 2.75rem;
    margin-bottom: -0.5rem;
    text-align: left;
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
  .buttons :global(.bite-round),
  .menu > :global(div > button) {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
    color: #fff;
    background: rgba(0, 0, 0, 0.6);
  }
  .menu > :global(div > button) {
    --color-text-secondary: #fff;
    /* On a phone the hover colour would stay after a tap. */
    background: rgba(0, 0, 0, 0.6) !important;
  }

  /* A phone on its side: the words go beside /bites' menu button, not under it. */
  @media (max-width: 1023px) and (max-height: 480px) {
    .bottom {
      padding-left: calc(env(safe-area-inset-left, 0px) + 4.25rem);
      padding-bottom: 0.5rem;
    }
    .buttons {
      flex-direction: row;
    }
    h2,
    .caption:not(.expanded) {
      -webkit-line-clamp: 1;
      line-clamp: 1;
    }
    .more {
      margin-bottom: 0;
    }
    .recipe:not(:empty) {
      margin-top: 0;
    }
  }
</style>
