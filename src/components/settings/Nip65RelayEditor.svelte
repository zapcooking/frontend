<script lang="ts">
  import { onMount } from 'svelte';
  import { ndk, ndkReady, userPublickey } from '$lib/nostr';
  import {
    parseNip65Tags,
    publishNip65RelayList,
    normalizeWssRelayUrl,
    fetchNip11RelayInfo,
    type Nip65RelayEntry,
    type Nip11RelayInfo
  } from '$lib/relays/nip65Editor';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import InfoIcon from 'phosphor-svelte/lib/Info';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import Button from '../Button.svelte';

  let entries: Nip65RelayEntry[] = [];
  let newUrl = '';
  let loading = false;
  let publishing = false;
  let lastUpdated: number | null = null;
  let status: { type: 'success' | 'error'; text: string } | null = null;
  let nip11ByUrl: Record<string, Nip11RelayInfo | 'loading'> = {};

  export async function load() {
    if (!$userPublickey) return;
    loading = true;
    status = null;
    try {
      await ndkReady;
      const events = await $ndk.fetchEvents({
        kinds: [10002],
        authors: [$userPublickey],
        limit: 1
      });
      const latest = Array.from(events).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
      if (latest) {
        entries = parseNip65Tags(latest.tags);
        lastUpdated = latest.created_at ?? null;
      } else {
        entries = [];
        lastUpdated = null;
      }
    } catch (err) {
      console.error('[Nip65RelayEditor] Failed to load:', err);
      status = { type: 'error', text: 'Failed to load NIP-65 relay list.' };
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    if ($userPublickey) load();
  });

  function addRelay() {
    status = null;
    const normalized = normalizeWssRelayUrl(newUrl);
    if (!normalized) {
      status = { type: 'error', text: 'Enter a valid wss:// relay URL.' };
      return;
    }
    if (entries.some((e) => e.url === normalized)) {
      status = { type: 'error', text: 'Relay is already in your NIP-65 list.' };
      return;
    }
    entries = [...entries, { url: normalized, read: true, write: true }];
    newUrl = '';
  }

  function removeRelay(url: string) {
    entries = entries.filter((e) => e.url !== url);
  }

  function toggleFlag(url: string, field: 'read' | 'write') {
    entries = entries.map((e) => (e.url === url ? { ...e, [field]: !e[field] } : e));
  }

  async function inspectRelay(url: string) {
    nip11ByUrl = { ...nip11ByUrl, [url]: 'loading' };
    const info = await fetchNip11RelayInfo(url);
    nip11ByUrl = { ...nip11ByUrl, [url]: info };
  }

  async function publish() {
    status = null;
    if (newUrl.trim()) addRelay();
    publishing = true;
    try {
      const ev = await publishNip65RelayList($ndk, entries, $userPublickey);
      lastUpdated = ev.created_at ?? Math.floor(Date.now() / 1000);
      status = { type: 'success', text: 'Published NIP-65 relay list (kind 10002).' };
    } catch (err) {
      status = {
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to publish relay list.'
      };
    } finally {
      publishing = false;
    }
  }
</script>

<div class="pt-4 border-t" style="border-color: var(--color-input-border);">
  <div class="flex items-center justify-between gap-2 mb-2">
    <div>
      <h3 class="text-sm font-medium" style="color: var(--color-text-primary);">
        Your Announced Relays (NIP-65 / kind 10002)
      </h3>
      <p class="text-xs text-caption">
        Tells other Nostr clients where you read (inbox) and write (outbox) events.
      </p>
    </div>
    <button
      type="button"
      on:click={load}
      disabled={loading}
      class="text-xs text-primary hover:underline disabled:opacity-50 shrink-0"
    >
      {loading ? 'Loading…' : 'Refresh'}
    </button>
  </div>

  {#if loading && entries.length === 0}
    <p class="text-xs text-caption py-2">Loading NIP-65 relay list…</p>
  {:else if entries.length === 0}
    <p class="text-xs text-caption py-2">
      No NIP-65 relay list published yet. Add relays below and publish so other clients can reach you.
    </p>
  {:else}
    <div class="flex flex-col gap-2 my-3">
      {#each entries as entry (entry.url)}
        {@const info = nip11ByUrl[entry.url]}
        <div
          class="flex flex-col gap-1.5 p-2.5 rounded-lg border"
          style="background-color: var(--color-input-bg); border-color: var(--color-input-border);"
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="text-xs font-mono break-all" style="color: var(--color-text-primary);">
              {entry.url}
            </span>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                on:click={() => toggleFlag(entry.url, 'read')}
                class="px-2 py-0.5 rounded text-xs font-medium transition-colors"
                style={entry.read
                  ? 'background: rgba(59, 130, 246, 0.16); color: #3b82f6;'
                  : 'background: var(--color-accent-gray); color: var(--color-caption); opacity: 0.6;'}
                title="Toggle Read (inbox)"
              >
                Read
              </button>
              <button
                type="button"
                on:click={() => toggleFlag(entry.url, 'write')}
                class="px-2 py-0.5 rounded text-xs font-medium transition-colors"
                style={entry.write
                  ? 'background: rgba(16, 185, 129, 0.16); color: #10b981;'
                  : 'background: var(--color-accent-gray); color: var(--color-caption); opacity: 0.6;'}
                title="Toggle Write (outbox)"
              >
                Write
              </button>
              <button
                type="button"
                on:click={() => inspectRelay(entry.url)}
                class="p-1 rounded hover:bg-accent-gray text-caption"
                title="Check NIP-11 relay info & RTT"
                aria-label="Inspect relay {entry.url}"
              >
                <InfoIcon size={15} />
              </button>
              <button
                type="button"
                on:click={() => removeRelay(entry.url)}
                class="p-1 rounded hover:bg-red-500/15 text-red-500"
                title="Remove relay"
                aria-label="Remove {entry.url}"
              >
                <TrashIcon size={15} />
              </button>
            </div>
          </div>

          {#if info === 'loading'}
            <p class="text-[11px] text-caption">Checking NIP-11 metadata & RTT…</p>
          {:else if info && typeof info === 'object'}
            <div class="text-[11px] text-caption flex flex-wrap items-center gap-x-3 gap-y-0.5">
              {#if info.ok}
                <span class="text-green-600 dark:text-green-400 font-medium">
                  {info.rttMs} ms
                </span>
                {#if info.name}<span class="font-medium">{info.name}</span>{/if}
                {#if info.limitation?.auth_required}<span class="text-amber-500">AUTH required</span>{/if}
                {#if info.limitation?.payment_required}<span class="text-amber-500">Paid</span>{/if}
                {#if info.supported_nips?.length}
                  <span>NIPs: {info.supported_nips.slice(0, 8).join(', ')}{info.supported_nips.length > 8 ? '…' : ''}</span>
                {/if}
              {:else}
                <span class="text-red-500">NIP-11 unavailable ({info.error}, {info.rttMs} ms)</span>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  <div class="flex gap-2 mt-2">
    <input
      type="url"
      bind:value={newUrl}
      placeholder="wss://relay.example.com"
      class="flex-1 min-w-0 input text-xs font-mono"
      on:keydown={(e) => e.key === 'Enter' && (e.preventDefault(), addRelay())}
    />
    <button
      type="button"
      on:click={addRelay}
      class="px-3 py-2 rounded-lg text-xs font-medium bg-accent-gray hover:opacity-80 flex items-center gap-1 shrink-0"
      style="color: var(--color-text-primary);"
    >
      <PlusIcon size={14} /> Add
    </button>
  </div>

  {#if status}
    <p
      class="text-xs mt-2 flex items-center gap-1.5 {status.type === 'success'
        ? 'text-green-600 dark:text-green-400'
        : 'text-red-500'}"
    >
      {#if status.type === 'success'}<CheckCircleIcon size={14} />{/if}
      {status.text}
    </p>
  {/if}

  <div class="flex items-center justify-between gap-2 mt-3">
    {#if lastUpdated}
      <span class="text-[11px] text-caption">
        Published {new Date(lastUpdated * 1000).toLocaleDateString()}
      </span>
    {:else}
      <span></span>
    {/if}
    <Button on:click={publish} primary={true} disabled={publishing || entries.length === 0}>
      {publishing ? 'Publishing…' : 'Publish NIP-65 List'}
    </Button>
  </div>
</div>
