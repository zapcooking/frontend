<script lang="ts">
  import Modal from './Modal.svelte';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import CodeIcon from 'phosphor-svelte/lib/Code';

  export let open = false;
  export let event: NDKEvent;

  let copied = false;

  $: rawObject = event
    ? {
        id: event.id,
        pubkey: event.pubkey,
        created_at: event.created_at,
        kind: event.kind,
        tags: event.tags || [],
        content: event.content || '',
        sig: event.sig || ''
      }
    : null;

  $: formattedJson = rawObject ? JSON.stringify(rawObject, null, 2) : '';

  $: relayUrls = (() => {
    try {
      return event?.onRelays?.map((r) => r.url).filter(Boolean) || [];
    } catch {
      return event?.relay?.url ? [event.relay.url] : [];
    }
  })();

  async function copyJson() {
    if (!formattedJson) return;
    try {
      await navigator.clipboard.writeText(formattedJson);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      // ignore clipboard errors
    }
  }
</script>

<Modal bind:open wide>
  <span slot="title" class="flex items-center gap-2">
    <CodeIcon size={20} />
    <span>Raw Nostr Event Inspector</span>
  </span>

  {#if rawObject}
    <div class="flex flex-col gap-3">
      <div
        class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs p-3 rounded-lg"
        style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
      >
        <div>
          <span class="font-semibold" style="color: var(--color-caption);">Kind:</span>
          <span class="ml-1 font-mono" style="color: var(--color-text-primary);">{rawObject.kind}</span>
        </div>
        <div>
          <span class="font-semibold" style="color: var(--color-caption);">Created:</span>
          <span class="ml-1 font-mono" style="color: var(--color-text-primary);">
            {rawObject.created_at ? new Date(rawObject.created_at * 1000).toISOString() : 'n/a'}
          </span>
        </div>
        <div class="sm:col-span-2 truncate">
          <span class="font-semibold" style="color: var(--color-caption);">Event ID:</span>
          <span class="ml-1 font-mono" style="color: var(--color-text-primary);">{rawObject.id}</span>
        </div>
        <div class="sm:col-span-2 truncate">
          <span class="font-semibold" style="color: var(--color-caption);">Author Pubkey:</span>
          <span class="ml-1 font-mono" style="color: var(--color-text-primary);">{rawObject.pubkey}</span>
        </div>
        {#if relayUrls.length > 0}
          <div class="sm:col-span-2">
            <span class="font-semibold" style="color: var(--color-caption);">Seen on relays:</span>
            <span class="ml-1 font-mono" style="color: var(--color-text-primary);">
              {relayUrls.join(', ')}
            </span>
          </div>
        {/if}
      </div>

      <div class="flex items-center justify-between">
        <span class="text-xs font-medium" style="color: var(--color-caption);">
          Signed Event JSON ({rawObject.tags.length} tags)
        </span>
        <button
          type="button"
          on:click={copyJson}
          class="flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-lg cursor-pointer"
          style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
        >
          {#if copied}
            <CheckIcon size={14} class="text-green-500" />
            <span>Copied</span>
          {:else}
            <CopyIcon size={14} />
            <span>Copy JSON</span>
          {/if}
        </button>
      </div>

      <pre
        class="text-xs font-mono p-3 rounded-lg overflow-auto max-h-[55vh] whitespace-pre-wrap break-all"
        style="background-color: var(--color-bg-secondary); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
      >{formattedJson}</pre>
    </div>
  {/if}
</Modal>
