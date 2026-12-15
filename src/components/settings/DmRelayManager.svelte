<script lang="ts">
  import { onMount } from 'svelte';
  import { ndk, ndkReady, userPublickey } from '$lib/nostr';
  import { getDMRelays, publishDMRelays } from '$lib/nip17';
  import { normalizeWssRelayUrl } from '$lib/relays/nip65Editor';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import Button from '../Button.svelte';

  const SUGGESTED_DM_RELAYS = [
    'wss://nos.lol',
    'wss://relay.primal.net',
    'wss://relay.damus.io',
    'wss://auth.nostr1.com'
  ];

  let relays: string[] = [];
  let newRelay = '';
  let loading = false;
  let saving = false;
  let status: { type: 'success' | 'error'; text: string } | null = null;

  async function load() {
    if (!$userPublickey) return;
    loading = true;
    try {
      await ndkReady;
      relays = await getDMRelays($ndk, $userPublickey);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    if ($userPublickey) load();
  });

  function addRelay(urlToAdd = newRelay) {
    status = null;
    const normalized = normalizeWssRelayUrl(urlToAdd);
    if (!normalized) {
      status = { type: 'error', text: 'Enter a valid wss:// relay URL.' };
      return;
    }
    if (relays.includes(normalized)) {
      status = { type: 'error', text: 'Relay is already in your DM relay list.' };
      return;
    }
    relays = [...relays, normalized];
    if (urlToAdd === newRelay) newRelay = '';
  }

  function removeRelay(url: string) {
    relays = relays.filter((r) => r !== url);
  }

  async function save() {
    status = null;
    if (newRelay.trim()) addRelay();
    saving = true;
    try {
      await publishDMRelays($ndk, relays);
      status = { type: 'success', text: 'Published NIP-17 DM relays (kind 10050).' };
    } catch (err) {
      status = {
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to publish DM relays.'
      };
    } finally {
      saving = false;
    }
  }
</script>

<div class="flex flex-col gap-3">
  <p class="text-xs text-caption">
    Preferred relays where other users deliver your encrypted NIP-17 direct messages (kind 10050).
  </p>

  {#if loading && relays.length === 0}
    <p class="text-xs text-caption">Loading DM relays…</p>
  {:else if relays.length > 0}
    <div class="flex flex-col gap-2">
      {#each relays as relay (relay)}
        <div
          class="flex items-center justify-between gap-2 p-2.5 rounded-lg border"
          style="background-color: var(--color-input-bg); border-color: var(--color-input-border);"
        >
          <span class="text-xs font-mono break-all" style="color: var(--color-text-primary);">
            {relay}
          </span>
          <button
            type="button"
            on:click={() => removeRelay(relay)}
            class="p-1 rounded hover:bg-red-500/15 text-red-500 shrink-0"
            title="Remove DM relay"
            aria-label="Remove {relay}"
          >
            <TrashIcon size={14} />
          </button>
        </div>
      {/each}
    </div>
  {:else}
    <p class="text-xs text-caption">
      No DM relays published yet. Senders fall back to your NIP-65 read relays.
    </p>
  {/if}

  <div class="flex gap-2">
    <input
      type="url"
      bind:value={newRelay}
      placeholder="wss://nos.lol"
      class="flex-1 min-w-0 input text-xs font-mono"
      on:keydown={(e) => e.key === 'Enter' && (e.preventDefault(), addRelay())}
    />
    <button
      type="button"
      on:click={() => addRelay()}
      class="px-3 py-2 rounded-lg text-xs font-medium bg-accent-gray hover:opacity-80 flex items-center gap-1 shrink-0"
      style="color: var(--color-text-primary);"
    >
      <PlusIcon size={14} /> Add
    </button>
  </div>

  <div class="flex flex-wrap gap-1.5">
    {#each SUGGESTED_DM_RELAYS as rec}
      {#if !relays.includes(rec)}
        <button
          type="button"
          on:click={() => addRelay(rec)}
          class="text-[11px] px-2 py-1 rounded-full border hover:bg-accent-gray transition-colors"
          style="border-color: var(--color-input-border); color: var(--color-caption);"
        >
          + {rec.replace('wss://', '')}
        </button>
      {/if}
    {/each}
  </div>

  {#if status}
    <p
      class="text-xs {status.type === 'success'
        ? 'text-green-600 dark:text-green-400'
        : 'text-red-500'}"
    >
      {status.text}
    </p>
  {/if}

  <div class="flex justify-end pt-1">
    <Button on:click={save} primary={true} disabled={saving || relays.length === 0}>
      {saving ? 'Publishing…' : 'Publish DM Relays'}
    </Button>
  </div>
</div>
