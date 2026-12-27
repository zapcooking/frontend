<script lang="ts">
  /** One person: picture and name when we have them, always the whole npub. */
  import { nip19 } from 'nostr-tools';
  import type { PersonProfile } from '$lib/freshAdmin';
  import { avatarUrl } from '$lib/imageOptimizer';

  export let pubkey: string;
  export let profile: PersonProfile | undefined = undefined;

  $: npub = nip19.npubEncode(pubkey);
  $: picture = profile?.picture ? (avatarUrl(profile.picture, 80) ?? profile.picture) : null;
  let broken = '';
</script>

<div class="flex items-center gap-3">
  {#if picture && picture !== broken}
    <img
      src={picture}
      alt=""
      width="40"
      height="40"
      loading="lazy"
      referrerpolicy="no-referrer"
      class="h-10 w-10 shrink-0 rounded-full object-cover"
      on:error={() => (broken = picture ?? '')}
    />
  {/if}
  <div class="min-w-0">
    {#if profile?.name}<strong class="block break-words">{profile.name}</strong>{/if}
    <span class="block break-all font-mono text-xs">{npub}</span>
  </div>
</div>
