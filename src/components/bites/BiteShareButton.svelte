<script lang="ts">
  /** Share a Bite's link: the phone's own share sheet, or copy it. */
  import ShareIcon from 'phosphor-svelte/lib/ShareNetwork';
  import { prefersNativeShare } from '$lib/live/share';
  import { showToast } from '$lib/toast';
  import { canUseNativeShare, copyToClipboard, getSiteOrigin, nativeShare } from '$lib/utils/share';

  export let path: string;
  export let title = '';
  let className = '';
  export { className as class };

  async function share() {
    const url = `${getSiteOrigin()}${path}`;
    const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    if (prefersNativeShare({ hasNativeShare: canUseNativeShare(), coarsePointer })) {
      await nativeShare({ title, text: title, url });
    } else if (await copyToClipboard(url)) showToast('success', 'Link copied');
    else showToast('error', "Couldn't copy the link. Long-press or select it to copy.");
  }
</script>

<button type="button" class={className} aria-label="Share" title="Share" on:click={share}>
  <slot><ShareIcon size={22} weight="bold" /></slot>
</button>
