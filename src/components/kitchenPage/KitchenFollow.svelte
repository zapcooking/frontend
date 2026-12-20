<script lang="ts">
  import { isSignedIn, requireAuth } from '$lib/auth/requireAuth';
  import { followPubkeysReady, followListReady, getFollowedPubkeys } from '$lib/followListCache';
  import { followErrorMessage, updateFollows } from '$lib/followUpdate';
  import { ndk, userPublickey } from '$lib/nostr';
  import { showToast } from '$lib/toast';

  export let pubkey: string;

  /** What the last tap here left, for this account. */
  let changed: { account: string; following: boolean } | null = null;
  let busy = false;

  $: inList = ($followPubkeysReady || $followListReady) && getFollowedPubkeys().has(pubkey);
  $: following =
    !!$userPublickey && (changed?.account === $userPublickey ? changed.following : inList);

  async function toggle() {
    if (busy) return;
    // After signing in this only ever follows: the account may already follow this cook.
    const resuming = !isSignedIn();
    if (!(await requireAuth({ kind: 'follow', reason: 'Sign in to follow' }))) return;
    const account = $userPublickey;
    if (!account || busy || account === pubkey) return;
    busy = true;
    try {
      const follows = await updateFollows(
        $ndk,
        account,
        following && !resuming ? { remove: [pubkey] } : { add: [pubkey] }
      );
      changed = { account, following: follows.has(pubkey) };
    } catch (error) {
      console.error('[KitchenFollow] Could not change the follow list:', error);
      showToast('error', followErrorMessage(error));
    } finally {
      busy = false;
    }
  }
</script>

{#if $userPublickey !== pubkey}
  <button
    type="button"
    on:click={toggle}
    disabled={busy}
    aria-pressed={following}
    class="min-h-11 rounded-full px-5 font-semibold transition-colors disabled:opacity-50 {following
      ? 'bg-input hover:bg-accent-gray'
      : 'bg-action hover:bg-action-hover text-on-action'}"
    style={following ? 'color: var(--color-text-primary)' : ''}
  >
    {following ? 'Following' : 'Follow'}
  </button>
{/if}
