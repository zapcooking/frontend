<script lang="ts">
  /** A line of text with its event's custom emoji (NIP-30) drawn in it. */
  import { emojiUrls, splitCustomEmoji } from '$lib/customEmoji';
  import EmojiGlyph from './EmojiGlyph.svelte';

  export let text: string;
  export let tags: string[][] | undefined = undefined;

  $: pieces = splitCustomEmoji(text ?? '', emojiUrls(tags));
</script>

{#each pieces as piece}<EmojiGlyph emoji={piece.text} url={piece.url} />{/each}
