<script lang="ts">
  /**
   * What was written with a payment. Anyone can send one, so a link is only opened after
   * a look at where it goes, and a picture is blurred unless it's from someone they follow.
   */
  import { onDestroy } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import { followsOf } from '$lib/wallet/follows';
  import { withCards } from '$lib/wallet/linkCard';
  import { messageParts } from '$lib/wallet/messageParts';
  import { stackedDialog, suspendWallet } from '$lib/wallet/stackedDialog';
  import { portal } from '../Modal.svelte';
  import MediaLightbox from '../MediaLightbox.svelte';
  import Button from '../Button.svelte';
  import WalletLink from './WalletLink.svelte';
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';

  export let message: string;
  /** All of it, not the first lines. */
  export let open = false;
  /** Who wrote it, null when that isn't certain. */
  export let from: string | null = null;

  let broken = new Set<string>();
  let shown = new Set<string>();
  $: ({ parts, pictures } = messageParts(message, broken));
  $: ({ words, links } = withCards(parts));

  let follows: Set<string> | null = null;
  $: if (from && parts.length + pictures.length && message.includes('http')) void whoTheyFollow($userPublickey);
  async function whoTheyFollow(me: string) {
    const read = me ? await followsOf($ndk, me).catch(() => null) : null;
    if (me === $userPublickey) follows = read;
  }
  $: known = !!from && (from === $userPublickey || !!follows?.has(from));

  let asking: { url: string; host: string; before: string } | null = null;
  function go() {
    if (asking) window.open(asking.url, '_blank', 'noopener,noreferrer');
    asking = null;
  }

  let picture = -1;
  let resume: (() => void) | null = null;
  // Only the ones that aren't blurred can be paged to.
  $: clear = pictures.filter((p) => known || shown.has(p));
  function press(url: string) {
    if (!known && !shown.has(url)) {
      shown = new Set(shown).add(url);
      return;
    }
    resume = suspendWallet();
    picture = clear.indexOf(url);
  }
  function closePicture() {
    picture = -1;
    resume?.();
    resume = null;
  }
  onDestroy(() => resume?.());
</script>

{#if words.length}
  <div class="message" class:open>
    {#each words as part}{#if 'text' in part}{part.text}{:else}<button
          type="button"
          class="link"
          title={part.url}
          on:click={() => (asking = part)}>{part.label}</button
        >{/if}{/each}
  </div>
{/if}

{#each links as link (link.url)}
  <WalletLink {link} picture={known} on:click={() => (asking = link)} />
{/each}

{#if pictures.length}
  <div class="pictures">
    {#each pictures as url (url)}
      {@const blurred = !known && !shown.has(url)}
      <button
        type="button"
        class="picture"
        on:click={() => press(url)}
        aria-label={blurred ? 'Show picture from someone you don\'t follow' : 'Enlarge picture'}
      >
        <img
          src={url}
          alt=""
          class:blurred
          loading="lazy"
          decoding="async"
          referrerpolicy="no-referrer"
          on:error={() => (broken = new Set(broken).add(url))}
        />
        {#if blurred}<span class="cover"><EyeSlashIcon size={18} /> Show</span>{/if}
      </button>
    {/each}
  </div>
{/if}

{#if picture >= 0}
  <MediaLightbox images={clear} bind:index={picture} onClose={closePicture} ariaLabel="Picture" />
{/if}

{#if asking}
  <div use:portal={document.body}>
    <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
    <div
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-[10001] p-4"
      on:click|self={() => (asking = null)}
    >
      <div
        class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
        style="background-color: var(--color-bg-primary);"
        role="dialog"
        aria-modal="true"
        aria-labelledby="open-link-title"
        use:stackedDialog={{ onEscape: () => (asking = null) }}
      >
        <h2 id="open-link-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
          Open this link?
        </h2>
        <p class="address">{asking.before}<strong>{asking.host}</strong>{asking.url.slice(asking.before.length + asking.host.length)}</p>
        <p class="text-caption text-sm mb-4">
          {#if known}It opens in a new tab.{:else}It's not from someone you follow. It opens in a new tab.{/if}
        </p>
        <div class="flex gap-3">
          <Button variant="outline" on:click={() => (asking = null)} class="flex-1">Cancel</Button>
          <Button on:click={go} class="flex-1">Open</Button>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .message {
    font-size: 0.875rem;
    line-height: 1.4;
    color: var(--color-text-primary);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }
  .message.open {
    display: block;
    white-space: pre-line;
  }
  /* Above the button that covers the whole row. */
  .link,
  .picture {
    position: relative;
    z-index: 1;
    cursor: pointer;
  }
  /* One line, cut short: all of it is shown before it opens. */
  .link {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
    text-align: start;
    color: var(--color-primary);
    text-decoration: underline;
    text-underline-offset: 0.15em;
  }
  .pictures {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding-block: 0.25rem;
  }
  .picture {
    overflow: hidden;
    width: 7rem;
    height: 7rem;
    border-radius: 0.625rem;
    background: var(--color-input-bg);
  }
  .picture img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  /* Larger, so that no clear edge shows. */
  .picture img.blurred {
    filter: blur(16px);
    transform: scale(1.3);
  }
  .cover {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: #fff;
    background: rgb(0 0 0 / 0.45);
  }
  .link:focus-visible,
  .picture:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  .address {
    margin-bottom: 0.5rem;
    max-height: 9rem;
    overflow-y: auto;
    font-size: 0.875rem;
    overflow-wrap: anywhere;
    color: var(--color-caption);
  }
  .address strong {
    color: var(--color-text-primary);
  }
</style>
