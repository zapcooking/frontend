<script lang="ts">
  import { outboxRelaySet } from '$lib/outboxPublish';
  import { onMount } from 'svelte';
  import { ndk, userPublickey, getCurrentRelays } from '$lib/nostr';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import { addClientTagToEvent } from '$lib/nip89';
  import { getOwnWriteRelays, resolveAuthorRelayHint } from '$lib/nip65Routing';
  import { firstValidRelayHint, observedEventRelays } from '$lib/relayHints';
  import RepeatIcon from 'phosphor-svelte/lib/Repeat';
  import ChatIcon from 'phosphor-svelte/lib/Chat';
  import { clickOutside } from '$lib/clickOutside';
  import {
    getEngagementStore,
    fetchEngagement,
    markEventAsProcessed,
    trackOptimisticRepost,
    clearOptimisticRepost,
    recordOwnRepostEventId,
    getOwnRepostEvent,
    clearOwnRepostEventId
  } from '$lib/engagementCache';
  import { publishDeletionById } from '$lib/eventDeletion';
  import { openComposerWithQuote } from '$lib/postComposerStore';

  export let event: NDKEvent;
  /** Set to false when an ancestor feed drives engagement via batchFetchEngagement. */
  export let autoFetch = true;

  const store = getEngagementStore(event.id);
  let showMenu = false;

  onMount(() => {
    if (!autoFetch) return;
    // Always fetch engagement data - fetchEngagement will check cache freshness
    // Batch fetch may be in progress, but individual fetch ensures counts load
    fetchEngagement($ndk, event, $userPublickey);
  });

  async function unrepost() {
    showMenu = false;
    if (!$userPublickey || !$ndk.signer) return;

    let own = getOwnRepostEvent(event.id);
    if (!own) {
      try {
        const found = await $ndk.fetchEvents({
          kinds: [6, 16],
          authors: [$userPublickey],
          '#e': [event.id]
        });
        const first = Array.from(found)[0];
        if (first?.id) {
          own = { id: first.id, kind: first.kind ?? 6 };
        }
      } catch {
        // best-effort lookup
      }
    }

    store.update((s) => ({
      ...s,
      reposts: { count: Math.max(0, s.reposts.count - 1), userReposted: false }
    }));
    clearOwnRepostEventId(event.id);

    if (own) {
      try {
        await publishDeletionById($ndk, own.id, own.kind);
      } catch (error) {
        console.error('Error undoing repost:', error);
        store.update((s) => ({
          ...s,
          reposts: { count: s.reposts.count + 1, userReposted: true }
        }));
        recordOwnRepostEventId(event.id, own.id, own.kind);
      }
    }
  }

  async function repost() {
    showMenu = false;

    if ($store.reposts.userReposted) {
      await unrepost();
      return;
    }

    if (!$userPublickey || !$ndk.signer) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }

    let repostEvent: NDKEvent | null = null;

    try {
      trackOptimisticRepost(event.id, $userPublickey);

      store.update((s) => ({
        ...s,
        reposts: { count: s.reposts.count + 1, userReposted: true }
      }));

      // NIP-18: kind 6 for kind 1 text notes, kind 16 generic repost for all other kinds
      const targetKind = event.kind ?? 1;
      const isGeneric = targetKind !== 1;
      repostEvent = new NDKEvent($ndk);
      repostEvent.kind = isGeneric ? 16 : 6;
      repostEvent.content = JSON.stringify(event.rawEvent());

      const relayUrl =
        (await resolveAuthorRelayHint(event.pubkey, observedEventRelays(event))) ||
        firstValidRelayHint([...(await getOwnWriteRelays($userPublickey)), ...getCurrentRelays()]);

      const tags: string[][] = [
        ['e', event.id, relayUrl],
        ['p', event.pubkey]
      ];
      if (isGeneric) {
        tags.push(['k', String(targetKind)]);
        if (targetKind >= 30000 && targetKind < 40000) {
          const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
          if (dTag !== undefined) {
            tags.push(['a', `${targetKind}:${event.pubkey}:${dTag}`, relayUrl]);
          }
        }
      }
      repostEvent.tags = tags;

      addClientTagToEvent(repostEvent);

      await repostEvent.sign();
      await repostEvent.publish(await outboxRelaySet(repostEvent, 'engagement'));

      if (repostEvent.id) {
        markEventAsProcessed(event.id, repostEvent.id);
        recordOwnRepostEventId(event.id, repostEvent.id, repostEvent.kind);
      }
    } catch (error) {
      console.error('Error reposting:', error);
      clearOptimisticRepost(event.id, $userPublickey);
      store.update((s) => ({
        ...s,
        reposts: { count: Math.max(0, s.reposts.count - 1), userReposted: false }
      }));
    }
  }

  function quote() {
    showMenu = false;

    if (!$userPublickey) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }

    const nevent = nip19.neventEncode({
      id: event.id,
      author: event.pubkey
    });

    openComposerWithQuote(nevent, event);

    window.dispatchEvent(
      new CustomEvent('quote-note', {
        detail: { nevent, event }
      })
    );
  }
</script>

<div class="relative">
  <button
    on:click={() => (showMenu = !showMenu)}
    class="flex items-center gap-1.5 cursor-pointer"
    class:opacity-50={!$userPublickey}
    title={!$userPublickey
      ? 'Login to repost'
      : $store.reposts.userReposted
        ? 'You reposted this'
        : 'Repost'}
  >
    <RepeatIcon
      size={20}
      weight={$store.reposts.userReposted ? 'fill' : 'regular'}
      class={$store.reposts.userReposted ? 'text-green-500' : 'text-caption'}
    />
    <span class="text-caption">
      {#if $store.loading}<span class="opacity-0">0</span>{:else}{$store.reposts.count}{/if}
    </span>
  </button>

  {#if showMenu}
    <div
      class="absolute bottom-full left-0 mb-2 bg-input rounded-lg shadow-lg py-1 z-50 min-w-[140px]"
      style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
      use:clickOutside
      on:click_outside={() => (showMenu = false)}
    >
      <button
        on:click={repost}
        class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2 whitespace-nowrap"
      >
        <RepeatIcon size={16} class={$store.reposts.userReposted ? 'text-green-500' : 'text-caption'} />
        {$store.reposts.userReposted ? 'Undo Repost' : 'Repost'}
      </button>
      <button
        on:click={quote}
        class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2"
      >
        <ChatIcon size={16} class="text-caption" />
        Quote
      </button>
    </div>
  {/if}
</div>
