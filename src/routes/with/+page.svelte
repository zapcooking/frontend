<script lang="ts">
  /** Your own link to send to a friend. Whoever opens it lands on /with/<who>. */
  import { onDestroy, onMount } from 'svelte';
  import { qr } from '@svelte-put/qr/svg';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import PaperPlaneTiltIcon from 'phosphor-svelte/lib/PaperPlaneTilt';
  import Button from '../../components/Button.svelte';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { friendLinkFor } from '$lib/friendLink';
  import { userPublickey } from '$lib/nostr';
  import { showToast } from '$lib/toast';
  import { canUseNativeShare, copyToClipboard, nativeShare } from '$lib/utils/share';
  import { resolveHandleForPubkey } from '$lib/vanityUrl';

  const TITLE = 'Share Zap Cooking with a friend';
  const DESCRIPTION = 'Send your link. Your friend joins free and follows you.';
  const IMAGE = 'https://zap.cooking/friend-share.png';

  let ready = false;
  let canShare = false;
  onMount(() => {
    ready = true;
    canShare = canUseNativeShare();
  });

  let link = '';
  $: void makeLink($userPublickey);
  /** Shown once the name is known, so it doesn't change under someone copying it. */
  async function makeLink(pubkey: string) {
    link = '';
    if (!pubkey) return;
    const handle = await resolveHandleForPubkey(pubkey);
    if (pubkey === $userPublickey) link = friendLinkFor(pubkey, handle);
  }

  let copied = false;
  let uncopy: ReturnType<typeof setTimeout>;
  onDestroy(() => clearTimeout(uncopy));
  async function copy() {
    if (!(await copyToClipboard(link))) {
      showToast('error', "Couldn't copy the link.");
      return;
    }
    copied = true;
    clearTimeout(uncopy);
    uncopy = setTimeout(() => (copied = false), 2000);
  }

  // False when they closed the share sheet too, so there's nothing to say then.
  const send = () => nativeShare({ title: 'Zap Cooking', text: 'Cook with me on Zap Cooking', url: link });

  const signIn = () => requireAuth({ kind: 'share', reason: 'Sign in to share with a friend' });
</script>

<svelte:head>
  <title>{TITLE}</title>
  <meta name="description" content={DESCRIPTION} />
  <link rel="canonical" href="https://zap.cooking/with" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="https://zap.cooking/with" />
  <meta property="og:title" content={TITLE} />
  <meta property="og:description" content={DESCRIPTION} />
  <meta property="og:image" content={IMAGE} />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:site_name" content="zap.cooking" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content={TITLE} />
  <meta name="twitter:description" content={DESCRIPTION} />
  <meta name="twitter:image" content={IMAGE} />
</svelte:head>

<!-- The site's own column, so it lines up with the footer. -->
<div class="w-full max-w-2xl">
  <div class="mx-auto flex w-full max-w-xs flex-col items-center pt-6 pb-10 text-center">
    <h1 class="text-2xl font-bold" style="color: var(--color-text-primary);">Share with a friend</h1>
    <p class="mt-1 text-sm" style="color: var(--color-caption);">Your friend joins free and follows you.</p>

    <!-- Nothing until it's known who is here: a member shouldn't see "Sign in" go by. -->
    {#if ready && !$userPublickey}
      <Button class="mt-6 min-h-11 w-full" on:click={signIn}>Sign in</Button>
    {:else}
      <div class="qr-card mt-5" aria-busy={!link}>
        {#if link}
          {#key link}
            <svg
              use:qr={{
                data: link,
                // The pan covers part of the code, so it carries more spare data.
                errorCorrectionLevel: 'Q',
                // Explicit fills: the default follows the theme's text color.
                moduleFill: '#000000',
                anchorOuterFill: '#000000',
                anchorInnerFill: '#000000'
              }}
              class="h-full w-full"
              role="img"
              aria-label="QR code for your link"
            />
          {/key}
          <span class="pan"><img src="/pan-qr-center.svg" alt="" /></span>
        {/if}
      </div>
      <p class="mt-3 h-5 w-full truncate text-sm" style="color: var(--color-text-primary);" title={link}>
        {link.replace('https://', '')}
      </p>
      {#if canShare}
        <Button class="mt-4 min-h-11 w-full" disabled={!link} on:click={send}>
          <PaperPlaneTiltIcon size={20} weight="bold" />
          Send link
        </Button>
      {/if}
      <Button
        variant={canShare ? 'secondary' : 'primary'}
        class="{canShare ? 'mt-3' : 'mt-4'} min-h-11 w-full"
        disabled={!link}
        on:click={copy}
      >
        {#if copied}<CheckIcon size={20} weight="bold" />Copied!{:else}<CopyIcon size={20} weight="bold" />Copy link{/if}
      </Button>
    {/if}
  </div>
</div>

<style>
  .qr-card {
    position: relative;
    width: 15.5rem;
    height: 15.5rem;
    padding: 0.75rem;
    border-radius: 0.875rem;
    background: #fff;
  }
  .pan {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .pan img {
    width: 2.75rem;
    height: 2.75rem;
    padding: 0.25rem;
    border-radius: 50%;
    background: #fff;
  }
</style>
