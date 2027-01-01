<script lang="ts">
  /**
   * Your posts that are still being mined or sent, dimmed, where they will land
   * ($lib/stores/sendingPosts). With `targets`, the replies to those notes; without, new
   * posts. `arrived` is what the page already shows: a post in there is left to the real one.
   */
  import { onDestroy } from 'svelte';
  import { userPublickey } from '$lib/nostr';
  import {
    forgetSent,
    sendingPosts,
    settleSent,
    type SendingPost
  } from '$lib/stores/sendingPosts';
  import Avatar from './Avatar.svelte';
  import CustomName from './CustomName.svelte';
  import NoteContent from './NoteContent.svelte';
  import SensitiveCover from './SensitiveCover.svelte';

  export let targets: string[] | null = null;
  export let arrived: { pubkey: string; content: string; created_at?: number }[] = [];
  /** The Pantry feed: only posts that go to the Pantry alone. Any other feed: only the rest. */
  export let pantry = false;
  /** Under a reply, on its rail. */
  export let nested = false;

  const isHere = (p: SendingPost, ids: string[] | null, inPantry: boolean) =>
    ids ? !!p.targetId && ids.includes(p.targetId) : !p.targetId && p.pantryOnly === inPantry;

  $: settleSent($sendingPosts, arrived);
  $: posts = $sendingPosts.filter((p) => p.pubkey === $userPublickey && isHere(p, targets, pantry));

  /** A poll's choices, which are in its tags. */
  const options = (p: SendingPost) =>
    p.kind === 1 || p.kind === 1111
      ? []
      : p.tags.filter((t) => t[0] === 'option' || t[0] === 'poll_option').map((t) => t[2]);

  onDestroy(() => forgetSent((p) => isHere(p, targets, pantry)));
</script>

{#each posts as post (post.id)}
  <!-- Not a real post yet: nothing in it can be pressed. -->
  <article
    class="sending-post"
    class:nested
    class:sent={post.state === 'sent'}
    aria-busy={post.state !== 'sent'}
    inert
  >
    <div class="flex items-center gap-3 mb-2 min-w-0">
      <Avatar pubkey={post.pubkey} size={nested ? 28 : 32} />
      <span class="font-semibold truncate min-w-0 text-[15px]">
        <CustomName pubkey={post.pubkey} interactive={false} />
      </span>
      <span class="text-xs flex-shrink-0" style="color: var(--color-caption)">
        {post.state === 'mining' ? 'Mining…' : post.state === 'sending' ? 'Sending…' : 'now'}
      </span>
    </div>
    <div class="leading-normal {nested ? 'text-[14px]' : 'text-[15px]'}">
      <SensitiveCover event={{ tags: post.tags }}>
        <!-- Nothing it links to is looked up until it is out: it may still be stopped. -->
        <NoteContent content={post.content} emojiTags={post.tags} quiet={post.state !== 'sent'} />
        {#each options(post) as option}
          <div class="sending-option">{option}</div>
        {/each}
      </SensitiveCover>
    </div>
  </article>
{/each}

<style>
  .sending-post {
    padding: 0.75rem 0;
    color: var(--color-text-primary);
    opacity: 0.55;
    transition: opacity 0.2s ease;
  }
  .sending-post.nested {
    padding-left: 1.125rem;
  }
  .sending-post.sent {
    opacity: 1;
  }
  .sending-option {
    margin-top: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
  }
  @media (prefers-reduced-motion: reduce) {
    .sending-post {
      transition: none;
    }
  }
</style>
