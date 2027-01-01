<script lang="ts">
  import { profileFor } from '$lib/profileStore';
  import { formatDisplayName } from '$lib/profileResolver';
  import { getAnonChefName } from '$lib/anonName';

  export let pubkey: string;

  // "By …" in search results: the name, or the site's friendly stand-in. The
  // line keeps its height while the name loads.
  $: profile = profileFor(pubkey);
  $: name =
    $profile.status === 'found'
      ? formatDisplayName($profile.profile) || getAnonChefName(pubkey)
      : $profile.status === 'missing' || $profile.status === 'unconfirmed'
        ? getAnonChefName(pubkey)
        : '';
</script>

<span class="cook">{name ? `By ${name}` : '\u00a0'}</span>

<style>
  .cook {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.8125rem;
    line-height: 1.125rem;
    color: var(--color-caption);
  }
</style>
