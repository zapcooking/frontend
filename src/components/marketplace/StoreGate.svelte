<script lang="ts">
  /**
   * What the My Store pages show around their own content. New stores aren't
   * open, so only a member who already has a store or a listing gets through.
   * A check that fails says so and can be tried again; it is never shown as
   * "stores aren't available".
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { signInPath } from '$lib/auth/signInReturn';
  import { fetchOwnMembership } from '$lib/membership/ownStatus';
  import { fetchOwnStore, storeAccess, type OwnStore } from '$lib/marketplace/ownStore';
  import { userPublickey } from '$lib/nostr';
  import PanLoader from '../PanLoader.svelte';
  import StorefrontIcon from 'phosphor-svelte/lib/Storefront';

  /** True once the page's own content is showing. */
  export let open = false;

  const dispatch = createEventDispatcher<{ open: OwnStore }>();
  let view: 'checking' | 'membership-unknown' | 'store-unknown' | 'closed' | 'open' = 'checking';

  async function check() {
    view = 'checking';
    const { state } = await fetchOwnMembership($userPublickey);
    if (state === 'unknown') return (view = 'membership-unknown');
    if (state === 'inactive') return (view = 'closed');
    const own = await fetchOwnStore($userPublickey);
    const access = storeAccess(own);
    if (access !== 'open') return (view = access === 'closed' ? 'closed' : 'store-unknown');
    view = 'open';
    open = true;
    dispatch('open', own);
  }

  onMount(() => {
    if (!$userPublickey) {
      goto(signInPath());
      return;
    }
    void check();
  });
</script>

{#if view === 'open'}
  <slot />
{:else if view === 'checking'}
  <div class="flex justify-center py-12">
    <PanLoader size="md" />
  </div>
{:else if view === 'closed'}
  <div
    class="text-center py-12 px-6 rounded-2xl"
    style="background-color: var(--color-bg-secondary);"
  >
    <StorefrontIcon size={64} weight="thin" class="mx-auto mb-4 opacity-50" />
    <h2 class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
      Stores aren't available right now
    </h2>
    <p class="text-sm mb-6 max-w-md mx-auto" style="color: var(--color-text-secondary)">
      We're not offering stores on Zap Cooking at the moment.
    </p>
    <a
      href="/explore"
      class="inline-block px-6 py-3 rounded-xl font-semibold"
      style="background-color: var(--color-action); color: var(--color-on-action);"
    >
      Back to recipes
    </a>
    <p class="text-sm mt-6" style="color: var(--color-text-secondary)">
      Already have a store? <a href="/support" class="underline">Contact support.</a>
    </p>
  </div>
{:else}
  <section
    class="rounded-xl shadow-sm p-5 md:p-6 text-center"
    style="border: 1px solid var(--color-input-border); background-color: var(--color-bg-secondary)"
  >
    <p class="mb-4" style="color: var(--color-text-secondary)">
      {view === 'membership-unknown'
        ? "We couldn't check your membership right now."
        : "We couldn't check whether you have a store."}
    </p>
    <button
      type="button"
      on:click={check}
      class="px-5 py-2 rounded-lg font-medium"
      style="border: 1px solid var(--color-input-border); color: var(--color-text-primary)"
    >
      Try again
    </button>
  </section>
{/if}
