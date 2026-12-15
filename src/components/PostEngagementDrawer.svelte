<script lang="ts">
  import { slide } from 'svelte/transition';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import AppWindowIcon from 'phosphor-svelte/lib/AppWindow';
  import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
  import BroadcastIcon from 'phosphor-svelte/lib/Broadcast';
  import ClockIcon from 'phosphor-svelte/lib/Clock';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import QuotesIcon from 'phosphor-svelte/lib/Quotes';
  import SmileyIcon from 'phosphor-svelte/lib/Smiley';
  import { nip19 } from 'nostr-tools';
  import { ndk } from '$lib/nostr';
  import { formatCompactTime, formatSats } from '$lib/utils';
  import { kindCaption } from '$lib/eventKindLabel';
  import { parseClientTag } from '$lib/clientTag';
  import {
    loadPostEngagementDetails,
    type PostEngagementDetails
  } from '$lib/postEngagementDetails';
  import PostEngagementPerson from './PostEngagementPerson.svelte';
  import ZapCommentContent from './ZapCommentContent.svelte';
  import ClientAttribution from './ClientAttribution.svelte';

  export let event: NDKEvent;
  export let open = false;

  const emptyDetails = (): PostEngagementDetails => ({
    reactions: [],
    zaps: [],
    reposts: [],
    quotes: [],
    relays: []
  });

  let details = emptyDetails();
  let loading = false;
  let attempted = false;
  let failed = false;
  let activeEventId = '';
  let requestToken = 0;

  function reset(nextEventId: string) {
    activeEventId = nextEventId;
    details = emptyDetails();
    loading = false;
    attempted = false;
    failed = false;
    requestToken += 1;
  }

  async function loadDetails() {
    const token = ++requestToken;
    const eventId = event.id;
    loading = true;
    failed = false;

    try {
      details = await loadPostEngagementDetails($ndk, event, (update) => {
        if (token === requestToken && eventId === activeEventId) details = update;
      });
    } catch (error) {
      if (token === requestToken) {
        console.error('[PostEngagementDrawer] Failed to load post activity:', error);
        failed = true;
      }
    } finally {
      if (token === requestToken) loading = false;
    }
  }

  function relayLabel(url: string): string {
    return url.replace(/^wss?:\/\//, '').replace(/\/$/, '');
  }

  /** "Oct 10, 2026 · 5:05 PM" — the full timestamp the header's relative
   *  time abstracts away (iOS drawer parity). */
  function absoluteTimestamp(ts?: number): string {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    const date = d.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
    const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return `${date} · ${time}`;
  }

  $: hasClientTag = Boolean(parseClientTag(event.tags || []));

  $: hasDetails =
    details.reactions.length > 0 ||
    details.zaps.length > 0 ||
    details.reposts.length > 0 ||
    details.quotes.length > 0 ||
    details.relays.length > 0;
  $: if (event.id !== activeEventId) reset(event.id);
  $: if (open && !attempted && event.id) {
    attempted = true;
    void loadDetails();
  }
</script>

{#if open}
  <div
    class="drawer"
    transition:slide={{ duration: 180 }}
    data-stop-card-navigation
    aria-live="polite"
  >
    {#if loading && !hasDetails}
      <div class="skeleton-list" aria-label="Loading post activity">
        {#each [1, 2, 3] as _}
          <div class="skeleton-row">
            <span class="skeleton-avatar"></span>
            <span class="skeleton-name"></span>
          </div>
        {/each}
      </div>
    {:else if failed && !hasDetails}
      <p class="empty-state">Post activity could not be loaded.</p>
    {:else if !loading && !hasDetails}
      <p class="empty-state">No post activity found on connected relays.</p>
    {:else}
      <div class="drawer-scroll">
        {#if details.zaps.length > 0}
          <section class="detail-section" aria-labelledby={`zaps-${event.id}`}>
            <h3 id={`zaps-${event.id}`} class="section-heading zap-heading">
              <LightningIcon size={18} weight="fill" />
              <span>Zaps</span>
              <span class="section-count">{details.zaps.length}</span>
            </h3>
            <div class="detail-list">
              {#each details.zaps as zap (zap.id)}
                <div class="zap-entry">
                  <PostEngagementPerson pubkey={zap.pubkey} size={32}>
                    <span class="zap-meta">
                      <strong>{formatSats(zap.amount)} sats</strong>
                      {#if zap.timestamp > 0}
                        <span>{formatCompactTime(zap.timestamp)}</span>
                      {/if}
                    </span>
                  </PostEngagementPerson>
                  {#if zap.comment}
                    <div class="zap-comment">
                      <ZapCommentContent comment={zap.comment} />
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          </section>
        {/if}

        {#if details.reposts.length > 0}
          <section class="detail-section" aria-labelledby={`reposts-${event.id}`}>
            <h3 id={`reposts-${event.id}`} class="section-heading repost-heading">
              <ArrowsClockwiseIcon size={18} weight="bold" />
              <span>Reposts</span>
              <span class="section-count">{details.reposts.length}</span>
            </h3>
            <div class="people-grid">
              {#each details.reposts as pubkey (pubkey)}
                <PostEngagementPerson {pubkey} />
              {/each}
            </div>
          </section>
        {/if}

        {#if details.quotes.length > 0}
          <section class="detail-section" aria-labelledby={`quotes-${event.id}`}>
            <h3 id={`quotes-${event.id}`} class="section-heading">
              <QuotesIcon size={18} weight="bold" />
              <span>Quotes</span>
              <span class="section-count">{details.quotes.length}</span>
            </h3>
            <div class="detail-list">
              {#each details.quotes as quote (quote.id)}
                <a
                  href={`/${nip19.noteEncode(quote.id)}`}
                  class="block rounded-lg p-2 transition-colors hover:opacity-85"
                  style="background-color: var(--color-input-bg);"
                >
                  <PostEngagementPerson pubkey={quote.pubkey} size={24}>
                    {#if quote.timestamp > 0}
                      <span class="text-xs" style="color: var(--color-caption);">
                        {formatCompactTime(quote.timestamp)}
                      </span>
                    {/if}
                  </PostEngagementPerson>
                  {#if quote.content}
                    <p
                      class="text-xs mt-1 line-clamp-3 break-words"
                      style="color: var(--color-text-primary);"
                    >
                      {quote.content}
                    </p>
                  {/if}
                </a>
              {/each}
            </div>
          </section>
        {/if}

        {#if details.reactions.length > 0}
          <section class="detail-section" aria-labelledby={`reactions-${event.id}`}>
            <h3 id={`reactions-${event.id}`} class="section-heading">
              <SmileyIcon size={18} weight="bold" />
              <span>Reactions</span>
              <span class="section-count">
                {details.reactions.reduce((total, group) => total + group.pubkeys.length, 0)}
              </span>
            </h3>
            <div class="reaction-list">
              {#each details.reactions as group (group.emoji)}
                <div class="reaction-group">
                  <span class="reaction-emoji" title={`${group.pubkeys.length} reactions`}>
                    {group.emoji}
                  </span>
                  <div class="people-grid">
                    {#each group.pubkeys as pubkey (pubkey)}
                      <PostEngagementPerson {pubkey} />
                    {/each}
                  </div>
                </div>
              {/each}
            </div>
          </section>
        {/if}

        {#if details.relays.length > 0}
          <section class="detail-section" aria-labelledby={`relays-${event.id}`}>
            <h3 id={`relays-${event.id}`} class="section-heading">
              <BroadcastIcon size={18} weight="bold" />
              <span>Seen on</span>
              <span class="section-count">{details.relays.length}</span>
            </h3>
            <div class="relay-list">
              {#each details.relays as relay (relay)}
                <span class="relay-pill" title={relay}>{relayLabel(relay)}</span>
              {/each}
            </div>
          </section>
        {/if}
      </div>

      <!-- Intrinsic metadata rows (iOS drawer parity) — rendered in EVERY
           settled state, including empty/error: the timestamp and client
           belong to the note, not to whatever engagement the relays
           happened to return. -->
      <div class="drawer-meta">
        {#if event.kind != null}
          <p class="kind-row">{kindCaption(event.kind)}</p>
        {/if}
        {#if event.created_at}
          <div class="meta-row">
            <ClockIcon size={14} weight="bold" />
            <span>{absoluteTimestamp(event.created_at)}</span>
          </div>
        {/if}
        {#if hasClientTag}
          <div class="meta-row">
            <AppWindowIcon size={14} weight="bold" />
            <ClientAttribution tags={event.tags} enableEnrichment={true} bare />
          </div>
        {/if}
      </div>

      {#if loading}
        <div class="loading-line" aria-label="Refreshing post activity"></div>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .drawer {
    position: relative;
    /* iOS drawer: an inset rounded card, not a ruled section — no top
       border line. */
    margin: 0.375rem 0 0.25rem;
    border-radius: 0.75rem;
    background: var(--color-card-sunken);
    color: var(--color-text-primary);
    overflow: hidden;
  }

  .drawer-scroll {
    display: flex;
    max-height: min(30rem, 60vh);
    flex-direction: column;
    gap: 0.875rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0.75rem 0.75rem 0.875rem;
    scrollbar-width: thin;
    scrollbar-color: var(--color-input-border) transparent;
  }

  .detail-section {
    min-width: 0;
  }

  .section-heading {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    margin: 0 0 0.25rem;
    color: var(--color-text-secondary);
    font-size: 0.75rem;
    font-weight: 700;
    line-height: 1.25rem;
    text-transform: uppercase;
  }

  .section-count {
    color: var(--color-caption);
    font-variant-numeric: tabular-nums;
  }

  /* Intrinsic metadata block (kind, full timestamp, client attribution) —
     rendered below the scroll area in every settled state. */
  .drawer-meta {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    padding: 0 0.75rem 0.75rem;
  }

  /* Kind row ("KIND 1111 · COMMENT") — quiet metadata: caption size and
     color, normal weight, a step dimmer than the section headings.
     Intrinsic to the event, so it renders even when no relay-sourced
     section does. */
  .kind-row {
    margin: 0;
    color: var(--color-caption);
    font-size: 0.75rem;
    font-weight: 400;
    line-height: 1.25rem;
    font-variant-numeric: tabular-nums;
  }

  /* Intrinsic metadata rows (full timestamp, client attribution) — same
     quiet register as the kind row, with a small leading glyph. */
  .meta-row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    color: var(--color-caption);
    font-size: 0.8125rem;
    line-height: 1.35rem;
    font-variant-numeric: tabular-nums;
  }

  .zap-heading {
    color: #f97316;
  }

  .repost-heading {
    color: #22c55e;
  }

  .detail-list,
  .reaction-list {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  .people-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: 0.125rem 0.75rem;
    min-width: 0;
  }

  .zap-entry {
    min-width: 0;
  }

  .reaction-group {
    display: grid;
    grid-template-columns: 2rem minmax(0, 1fr);
    align-items: start;
    gap: 0.375rem;
  }

  .reaction-emoji {
    display: flex;
    min-height: 2.625rem;
    align-items: center;
    justify-content: center;
    font-size: 1.125rem;
  }

  .zap-meta {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    align-items: flex-end;
    color: var(--color-caption);
    font-size: 0.6875rem;
    font-variant-numeric: tabular-nums;
  }

  .zap-meta strong {
    color: #f97316;
    font-size: 0.8125rem;
  }

  .zap-comment {
    margin: -0.125rem 0 0.25rem 3rem;
    color: var(--color-text-secondary);
    font-size: 0.8125rem;
    line-height: 1.25rem;
    overflow-wrap: anywhere;
  }

  .relay-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }

  .relay-pill {
    display: inline-flex;
    max-width: 100%;
    padding: 0.25rem 0.625rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    background: var(--color-input-bg);
    color: var(--color-text-secondary);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.125rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .skeleton-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
  }

  .skeleton-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
  }

  .skeleton-avatar,
  .skeleton-name {
    display: block;
    background: var(--color-skeleton-base);
    animation: pulse 1.2s ease-in-out infinite alternate;
  }

  .skeleton-avatar {
    width: 2rem;
    height: 2rem;
    border-radius: 9999px;
  }

  .skeleton-name {
    width: min(11rem, 55%);
    height: 0.75rem;
    border-radius: 4px;
  }

  .empty-state {
    margin: 0;
    padding: 1rem;
    color: var(--color-text-secondary);
    font-size: 0.875rem;
    text-align: center;
  }

  .loading-line {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    height: 2px;
    background: var(--color-primary);
    transform-origin: left;
    animation: loading 1s ease-in-out infinite;
  }

  @keyframes loading {
    0% {
      transform: scaleX(0);
      opacity: 0.4;
    }
    50% {
      transform: scaleX(0.7);
      opacity: 1;
    }
    100% {
      transform: scaleX(1);
      opacity: 0;
    }
  }

  @keyframes pulse {
    from {
      opacity: 0.45;
    }
    to {
      opacity: 0.9;
    }
  }

  @media (max-width: 639px) {
    .drawer-scroll {
      max-height: 55vh;
      gap: 0.75rem;
      padding-top: 0.625rem;
      padding-bottom: 0.75rem;
      padding-right: 0.5rem;
      padding-left: 0.5rem;
    }

    .people-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .skeleton-avatar,
    .skeleton-name,
    .loading-line {
      animation: none;
    }
  }
</style>
