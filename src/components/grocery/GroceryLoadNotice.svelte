<script lang="ts">
  /** Shown when grocery lists couldn't be loaded or unlocked, instead of "you have none". */
  import { askAgain, type AskAgain } from '$lib/askAgain';
  import { isExtensionMissing } from '$lib/extensionRestore';
  import { userPublickey } from '$lib/nostr';
  import { NO_SIGNER, lockedText } from '$lib/grocery/lockedCopy';
  import { groceryStore, groceryLists, groceryLoading } from '$lib/stores/groceryStore';

  /** Loads the lists again. Called from a tap, so the signer may be asked again. */
  export let retry: (again: AskAgain) => unknown = (again) => groceryStore.load({ again });

  $: ({ lockedWhy, locked } = $groceryStore);
  $: extensionMissing = isExtensionMissing($userPublickey);
</script>

<div
  role="alert"
  class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/30"
>
  <p class="text-sm flex-1 min-w-[12rem]" style="color: var(--color-text-primary)">
    {extensionMissing || lockedWhy === 'signer'
      ? NO_SIGNER
      : lockedWhy
        ? lockedText(locked.length, $groceryLists.length)
        : $groceryLists.length > 0
          ? "Your grocery lists couldn't all be loaded. Some may be missing or out of date."
          : "Your grocery lists couldn't be loaded. Check your connection and try again."}
  </p>
  <button
    type="button"
    on:click={() => (extensionMissing ? location.reload() : retry(askAgain()))}
    disabled={$groceryLoading}
    class="min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50"
    style="color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
  >
    {$groceryLoading ? 'Loading…' : 'Try again'}
  </button>
</div>
