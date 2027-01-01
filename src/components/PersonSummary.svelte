<script lang="ts">
  import CustomAvatar from './CustomAvatar.svelte';
  import { getPersonAddress, getPersonName, type SearchProfile } from '$lib/profileSearchService';

  export let person: SearchProfile;
  export let size = 40;

  $: name = getPersonName(person);
  $: address = getPersonAddress(person);
  $: initials = name
    .split(/\s+/)
    .map((word) => word.match(/[\p{L}\p{N}]/u)?.[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
</script>

<span class="flex-shrink-0" aria-hidden="true">
  <CustomAvatar
    pubkey={person.pubkey}
    imageUrl={person.picture || null}
    {size}
    {initials}
    interactive={false}
  />
</span>
<span class="min-w-0">
  <span class="block truncate text-sm font-medium">{name}</span>
  {#if address}
    <span class="block truncate text-xs" style="color: var(--color-caption);">{address}</span>
  {/if}
</span>
