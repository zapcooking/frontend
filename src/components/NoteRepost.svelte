<script lang="ts">
  import { outboxRelaySet } from '$lib/outboxPublish';
  import { onMount } from 'svelte';
  import { ndk, userPublickey, getCurrentRelays } from '$lib/nostr';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import { addClientTagToEvent } from '$lib/nip89';
  import { getOwnWriteRelays, resolveAuthorRelayHint } from '$lib/nip65Routing';
  import { firstValidRelayHint, observedEventRelays } from '$lib/relayHints';
  import { isPantryOnly, PANTRY_POST_STAYS } from '$lib/pantryPosts';
  import { showToast } from '$lib/toast';
  import RepeatIcon from 'phosphor-svelte/lib/Repeat';
  import ChatIcon from 'phosphor-svelte/lib/Chat';
  import { clickOutside } from '$lib/clickOutside';
  import {
    getEngagementStore,
    fetchEngagement,
    markEventAsProcessed,
    trackOptimisticRepost,
    clearOptimisticRepost
  } from '$lib/engagementCache';
  import { openMonoWithQuote } from '$lib/monoComposerStore';

  export let event: NDKEvent;
  /** Set to false when an ancestor feed drives engagement via batchFetchEngagement. */
  export let autoFetch = true;

  const store = getEngagementStore(event.id);
  let showMenu = false;
  /** Read when the menu opens: another relay may have sent the post since. */
  let pantryOnly = false;
  /** Sent, and no relay has answered yet. */
  let reposting = false;

  function toggleMenu() {
    showMenu = !showMenu;
    if (showMenu) pantryOnly = isPantryOnly(event);
  }

  onMount(() => {
    if (!autoFetch) return;
    // Always fetch engagement data - fetchEngagement will check cache freshness
    // Batch fetch may be in progress, but individual fetch ensures counts load
    fetchEngagement($ndk, event, $userPublickey);
  });

  async function repost() {
    showMenu = false;

    if ($store.reposts.userReposted) {
      if (!reposting) showToast('info', 'You already reposted this.');
      return;
    }

    if (!$userPublickey || !$ndk.signer) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }

    if (isPantryOnly(event)) {
      showToast('info', PANTRY_POST_STAYS);
      return;
    }

    let repostEvent: NDKEvent | null = null;
    reposting = true;

    try {
      console.log('Creating repost for:', event.id);

      // Register the pending repost with engagementCache BEFORE the optimistic
      // store update, and before any await. When the relay echoes the just-
      // published kind-6 back through the shared subscription, processRepost
      // will find this entry via `optimisticReposts.has(...)` and skip its own
      // `count++`, leaving only the optimistic +1 below. Without this
      // pre-registration the echo double-counts. Matches the reaction pattern
      // in ReactionTrigger.svelte.
      trackOptimisticRepost(event.id, $userPublickey);

      // Optimistic update
      store.update((s) => ({
        ...s,
        reposts: { count: s.reposts.count + 1, userReposted: true }
      }));

      // Create kind 6 repost event (NIP-18)
      repostEvent = new NDKEvent($ndk);
      repostEvent.kind = 6;
      repostEvent.content = JSON.stringify(event.rawEvent());

      // NIP-18: e tag MUST include a relay URL as its third entry. Prefer the
      // original author's NIP-65 write relay (where the note is likeliest to
      // live), falling back to the observed relay, our own write relay, and
      // the app's public relay list.
      const relayUrl =
        (await resolveAuthorRelayHint(event.pubkey, observedEventRelays(event))) ||
        firstValidRelayHint([...(await getOwnWriteRelays($userPublickey)), ...getCurrentRelays()]);
      repostEvent.tags = [
        ['e', event.id, relayUrl],
        ['p', event.pubkey]
      ];

      // Add NIP-89 client tag
      addClientTagToEvent(repostEvent);

      await repostEvent.sign();
      console.log('Repost event signed:', repostEvent.id);

      await repostEvent.publish(await outboxRelaySet(repostEvent, 'engagement'));
      console.log('Successfully reposted');

      // Secondary protection — mark by event id AFTER publish succeeds so the
      // subscription's `processed.has(event.id)` short-circuit fires on any
      // later re-delivery (e.g. subscription restart). The pre-await
      // trackOptimisticRepost above is the primary defense against the
      // pre-publish-resolve echo race, matching the pattern in
      // ReactionTrigger.svelte. Marking only on success also avoids a
      // dangling mark on partial-publish-fail (rollback in catch block) that
      // would silence the echo from relays that did accept the event.
      if (repostEvent.id) {
        markEventAsProcessed(event.id, repostEvent.id);
      }
      // publish() throws unless a relay accepted it.
      showToast('success', 'Reposted');
    } catch (error) {
      console.error('Error reposting:', error);
      // Revert optimistic update + clear the optimistic-repost tracking so
      // a retry can re-register cleanly.
      clearOptimisticRepost(event.id, $userPublickey);
      store.update((s) => ({
        ...s,
        reposts: { count: s.reposts.count - 1, userReposted: false }
      }));
      showToast('error', "Couldn't repost. Please try again.");
    } finally {
      reposting = false;
    }
  }

  function quote() {
    showMenu = false;

    if (!$userPublickey) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }

    // Create nevent identifier for the note
    const nevent = nip19.neventEncode({
      id: event.id,
      author: event.pubkey
    });

    // Open Monocomposer with the quoted note
    openMonoWithQuote(nevent, event);

    // Also dispatch event for inline composer compatibility
    window.dispatchEvent(
      new CustomEvent('quote-note', {
        detail: { nevent, event }
      })
    );
  }
</script>

<div class="relative">
  <button
    on:click={toggleMenu}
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
      class="absolute bottom-full left-0 mb-2 bg-input rounded-lg shadow-lg py-1 z-50 min-w-[120px]"
      style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
      use:clickOutside
      on:click_outside={() => (showMenu = false)}
    >
      {#if !pantryOnly}
        <button
          on:click={repost}
          class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2"
        >
          <RepeatIcon size={16} class="text-caption" />
          Repost
        </button>
      {/if}
      <button
        on:click={quote}
        class="w-full px-4 py-2 text-left text-sm hover:bg-accent-gray flex items-center gap-2"
      >
        <!-- Same bubble glyph as the action row's comment button (Chat),
             not a raw emoji — the menu matches the bar's icon language. -->
        <ChatIcon size={16} class="text-caption" />
        Quote
      </button>
    </div>
  {/if}
</div>
