<script lang="ts">
  /**
   * Go live, shown to everyone. A confirmed non-member sees a Cook+ label
   * and is taken to the membership page; anyone else goes to the host page,
   * and the server decides who may host.
   */
  import { goto } from '$app/navigation';
  import VideoCameraIcon from 'phosphor-svelte/lib/VideoCamera';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { userPublickey } from '$lib/nostr';
  import { goLiveAccess, LIVE_MEMBERSHIP_PATH } from '$lib/live/config';
  import { membershipStatusMap, queueMembershipLookup } from '$lib/stores/membershipStatus';

  /** `quiet` beside the create button, `solid` as a page's main action. */
  export let variant: 'quiet' | 'solid' = 'solid';

  $: pk = $userPublickey ? $userPublickey.toLowerCase() : '';
  $: if (pk) queueMembershipLookup(pk);
  $: access = goLiveAccess(pk ? $membershipStatusMap[pk] : undefined);

  async function goLive() {
    if (!(await requireAuth({ kind: 'post', reason: 'Sign in to go live' }))) return;
    goto(access === 'non_member' ? LIVE_MEMBERSHIP_PATH : '/live/new');
  }
</script>

<button type="button" class="go-live {variant}" on:click={goLive}>
  <VideoCameraIcon size={20} />
  <span>Go live</span>
  {#if access === 'non_member'}<span class="cookplus">Cook+</span>{/if}
</button>

<style>
  .go-live {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 44px;
    padding: 0 1rem;
    border-radius: 9999px;
    border: 1px solid transparent;
    font-size: 0.875rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .go-live:focus-visible {
    outline: 2px solid var(--color-text-primary);
    outline-offset: 2px;
  }
  .quiet {
    color: var(--color-text-primary);
    background: var(--color-bg-secondary);
    border-color: var(--color-input-border);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  }
  .quiet:hover {
    background: color-mix(in srgb, var(--color-primary) 14%, var(--color-bg-secondary));
  }
  .solid {
    color: var(--color-on-action);
    background: var(--color-action);
  }
  .solid:hover {
    filter: brightness(1.08);
  }
  .cookplus {
    padding: 0.05rem 0.45rem;
    border-radius: 9999px;
    font-size: 0.6875rem;
    font-weight: 700;
    color: var(--color-on-action);
    background: var(--color-action);
  }
  .solid .cookplus {
    color: var(--color-action);
    background: var(--color-on-action);
  }
</style>
