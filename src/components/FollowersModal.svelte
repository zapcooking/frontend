<script lang="ts">
  import Modal from './Modal.svelte';
  import { ndk } from '$lib/nostr';
  import CustomAvatar from './CustomAvatar.svelte';
  import CustomName from './CustomName.svelte';
  import { nip19 } from 'nostr-tools';
  import type { NDKEvent, NDKFilter } from '@nostr-dev-kit/ndk';

  export let open = false;
  export let pubkey: string;

  let followers: string[] = [];
  let loading = false;
  let loadedFor = '';

  async function loadFollowers(targetPubkey: string) {
    if (!targetPubkey || !$ndk) return;
    loadedFor = targetPubkey;
    loading = true;
    try {
      const filter: NDKFilter = {
        kinds: [3],
        '#p': [targetPubkey],
        limit: 150
      };
      const events = await Promise.race([
        $ndk.fetchEvents(filter),
        new Promise<Set<NDKEvent>>((resolve) => setTimeout(() => resolve(new Set()), 4000))
      ]);
      const seen = new Set<string>();
      for (const ev of events) {
        if (ev.pubkey && ev.pubkey !== targetPubkey) {
          seen.add(ev.pubkey);
        }
      }
      followers = Array.from(seen);
    } catch {
      followers = [];
    } finally {
      loading = false;
    }
  }

  $: if (open && pubkey && pubkey !== loadedFor) {
    void loadFollowers(pubkey);
  }

  function profileHref(pk: string): string {
    try {
      return `/user/${nip19.npubEncode(pk)}`;
    } catch {
      return `/user/${pk}`;
    }
  }
</script>

<Modal bind:open compact>
  <span slot="title">Followers ({followers.length})</span>

  {#if loading}
    <p class="text-sm py-6 text-center" style="color: var(--color-caption);">
      Loading followers from relays...
    </p>
  {:else if followers.length === 0}
    <p class="text-sm py-6 text-center" style="color: var(--color-caption);">
      No followers found on connected relays.
    </p>
  {:else}
    <div class="flex flex-col gap-2 max-h-[60vh] overflow-y-auto pr-1">
      {#each followers as pk (pk)}
        <a
          href={profileHref(pk)}
          on:click={() => (open = false)}
          class="flex items-center gap-3 p-2 rounded-lg transition-colors hover:opacity-85"
          style="background-color: var(--color-input-bg);"
        >
          <CustomAvatar pubkey={pk} size={36} />
          <div class="min-w-0 flex-1">
            <CustomName pubkey={pk} interactive={false} className="font-medium text-sm truncate block" />
          </div>
        </a>
      {/each}
    </div>
  {/if}
</Modal>
