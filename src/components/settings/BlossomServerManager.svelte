<script lang="ts">
  import { onMount } from 'svelte';
  import { ndk, ndkReady, userPublickey } from '$lib/nostr';
  import {
    RECOMMENDED_BLOSSOM_SERVERS,
    fetchBlossomServers,
    publishBlossomServers,
    normalizeBlossomServerUrl,
    getBlossomMirrorEnabled,
    setBlossomMirrorEnabled,
    listBlossomBlobs,
    deleteBlossomBlob,
    type BlossomBlobDescriptor
  } from '$lib/blossomUpload';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUp';
  import Button from '../Button.svelte';

  let servers: string[] = [];
  let newServer = '';
  let mirrorEnabled = getBlossomMirrorEnabled();
  let loading = false;
  let saving = false;
  let status: { type: 'success' | 'error'; text: string } | null = null;

  // Optional BUD-02 blob gallery for the primary server
  let blobs: BlossomBlobDescriptor[] = [];
  let loadingBlobs = false;
  let blobsOpen = false;
  let deletingHash: string | null = null;

  async function load() {
    if (!$userPublickey) return;
    loading = true;
    try {
      await ndkReady;
      servers = await fetchBlossomServers($ndk, $userPublickey, true);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    if ($userPublickey) load();
  });

  function addServer(urlToAdd = newServer) {
    status = null;
    const normalized = normalizeBlossomServerUrl(urlToAdd);
    if (!normalized) {
      status = { type: 'error', text: 'Enter a valid https:// Blossom server URL.' };
      return;
    }
    if (servers.includes(normalized)) {
      status = { type: 'error', text: 'Server is already listed.' };
      return;
    }
    servers = [...servers, normalized];
    if (urlToAdd === newServer) newServer = '';
  }

  function removeServer(url: string) {
    servers = servers.filter((s) => s !== url);
  }

  function moveUp(index: number) {
    if (index <= 0) return;
    const copy = [...servers];
    [copy[index - 1], copy[index]] = [copy[index], copy[index - 1]];
    servers = copy;
  }

  function toggleMirror() {
    mirrorEnabled = !mirrorEnabled;
    setBlossomMirrorEnabled(mirrorEnabled);
  }

  async function save() {
    status = null;
    if (newServer.trim()) addServer();
    saving = true;
    try {
      await publishBlossomServers($ndk, servers, $userPublickey);
      status = { type: 'success', text: 'Published Blossom server list (BUD-03 kind 10063).' };
    } catch (err) {
      status = {
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to publish Blossom servers.'
      };
    } finally {
      saving = false;
    }
  }

  async function loadBlobs() {
    if (!$userPublickey || servers.length === 0) return;
    blobsOpen = true;
    loadingBlobs = true;
    status = null;
    try {
      blobs = await listBlossomBlobs($ndk, servers[0], $userPublickey);
    } catch (err) {
      status = {
        type: 'error',
        text: `Could not list blobs on ${servers[0]}: ${err instanceof Error ? err.message : 'error'}`
      };
      blobs = [];
    } finally {
      loadingBlobs = false;
    }
  }

  async function handleDeleteBlob(sha256: string) {
    if (servers.length === 0 || deletingHash) return;
    deletingHash = sha256;
    try {
      await deleteBlossomBlob($ndk, servers[0], sha256);
      blobs = blobs.filter((b) => b.sha256 !== sha256);
    } catch (err) {
      status = {
        type: 'error',
        text: err instanceof Error ? err.message : 'Delete failed'
      };
    } finally {
      deletingHash = null;
    }
  }
</script>

<div class="flex flex-col gap-3">
  <p class="text-xs text-caption">
    Configure your personal Blossom media servers (BUD-03 kind 10063). Uploads go to your primary
    server first and can automatically mirror to backups (BUD-04).
  </p>

  {#if loading && servers.length === 0}
    <p class="text-xs text-caption">Loading Blossom servers…</p>
  {:else if servers.length > 0}
    <div class="flex flex-col gap-2">
      {#each servers as server, i (server)}
        <div
          class="flex items-center justify-between gap-2 p-2.5 rounded-lg border"
          style="background-color: var(--color-input-bg); border-color: var(--color-input-border);"
        >
          <div class="flex items-center gap-2 min-w-0">
            {#if i === 0}
              <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-600 dark:text-amber-400 shrink-0">
                Primary
              </span>
            {:else}
              <span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-accent-gray text-caption shrink-0">
                Mirror
              </span>
            {/if}
            <span class="text-xs font-mono truncate" style="color: var(--color-text-primary);">
              {server}
            </span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            {#if i > 0}
              <button
                type="button"
                on:click={() => moveUp(i)}
                class="p-1 rounded hover:bg-accent-gray text-caption"
                title="Move up"
                aria-label="Move {server} up"
              >
                <ArrowUpIcon size={14} />
              </button>
            {/if}
            <button
              type="button"
              on:click={() => removeServer(server)}
              class="p-1 rounded hover:bg-red-500/15 text-red-500"
              title="Remove server"
              aria-label="Remove {server}"
            >
              <TrashIcon size={14} />
            </button>
          </div>
        </div>
      {/each}
    </div>
  {:else}
    <p class="text-xs text-caption">No Blossom servers configured yet (using default media host).</p>
  {/if}

  <div class="flex gap-2">
    <input
      type="url"
      bind:value={newServer}
      placeholder="https://blossom.primal.net"
      class="flex-1 min-w-0 input text-xs font-mono"
      on:keydown={(e) => e.key === 'Enter' && (e.preventDefault(), addServer())}
    />
    <button
      type="button"
      on:click={() => addServer()}
      class="px-3 py-2 rounded-lg text-xs font-medium bg-accent-gray hover:opacity-80 flex items-center gap-1 shrink-0"
      style="color: var(--color-text-primary);"
    >
      <PlusIcon size={14} /> Add
    </button>
  </div>

  <div class="flex flex-wrap gap-1.5">
    {#each RECOMMENDED_BLOSSOM_SERVERS as rec}
      {#if !servers.includes(rec)}
        <button
          type="button"
          on:click={() => addServer(rec)}
          class="text-[11px] px-2 py-1 rounded-full border hover:bg-accent-gray transition-colors"
          style="border-color: var(--color-input-border); color: var(--color-caption);"
        >
          + {rec.replace('https://', '')}
        </button>
      {/if}
    {/each}
  </div>

  <label class="flex items-center justify-between gap-3 pt-1 cursor-pointer">
    <div>
      <span class="text-xs font-medium block" style="color: var(--color-text-primary);">
        Auto-mirror uploads (BUD-04)
      </span>
      <span class="text-[11px] text-caption">
        Automatically mirror new uploads to secondary servers in your list for redundancy.
      </span>
    </div>
    <input type="checkbox" checked={mirrorEnabled} on:change={toggleMirror} class="cursor-pointer" />
  </label>

  {#if status}
    <p
      class="text-xs {status.type === 'success'
        ? 'text-green-600 dark:text-green-400'
        : 'text-red-500'}"
    >
      {status.text}
    </p>
  {/if}

  <div class="flex items-center justify-between gap-2 pt-1">
    {#if servers.length > 0}
      <button
        type="button"
        on:click={loadBlobs}
        disabled={loadingBlobs}
        class="text-xs text-primary hover:underline disabled:opacity-50"
      >
        {loadingBlobs ? 'Loading media…' : 'Manage uploaded blobs'}
      </button>
    {:else}
      <span></span>
    {/if}
    <Button on:click={save} primary={true} disabled={saving}>
      {saving ? 'Publishing…' : 'Publish Blossom List'}
    </Button>
  </div>

  {#if blobsOpen}
    <div class="pt-3 border-t" style="border-color: var(--color-input-border);">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-medium" style="color: var(--color-text-primary);">
          Uploaded blobs on {servers[0]?.replace('https://', '')} ({blobs.length})
        </span>
        <button
          type="button"
          class="text-xs text-caption hover:underline"
          on:click={() => (blobsOpen = false)}
        >
          Close
        </button>
      </div>
      {#if loadingBlobs}
        <p class="text-xs text-caption">Fetching blob list…</p>
      {:else if blobs.length === 0}
        <p class="text-xs text-caption">No blobs returned by this server.</p>
      {:else}
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-64 overflow-y-auto">
          {#each blobs.slice(0, 30) as blob (blob.sha256)}
            <div
              class="relative rounded-lg overflow-hidden border p-1.5 flex flex-col gap-1"
              style="border-color: var(--color-input-border); background: var(--color-input-bg);"
            >
              {#if blob.type?.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/i.test(blob.url)}
                <img
                  src={blob.url}
                  alt="Uploaded blob"
                  loading="lazy"
                  class="w-full h-20 object-cover rounded"
                />
              {:else}
                <div class="w-full h-20 flex items-center justify-center text-[10px] font-mono text-caption bg-accent-gray rounded">
                  {blob.type || 'file'}
                </div>
              {/if}
              <div class="flex items-center justify-between gap-1">
                <a
                  href={blob.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-[10px] font-mono truncate text-primary hover:underline"
                >
                  {blob.sha256.slice(0, 10)}…
                </a>
                <button
                  type="button"
                  disabled={deletingHash === blob.sha256}
                  on:click={() => handleDeleteBlob(blob.sha256)}
                  class="p-1 text-red-500 hover:bg-red-500/15 rounded disabled:opacity-40"
                  title="Delete blob from server"
                  aria-label="Delete blob"
                >
                  <TrashIcon size={12} />
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
