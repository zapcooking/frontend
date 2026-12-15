<script lang="ts">
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import ReactionTrigger from './Reactions/ReactionTrigger.svelte';

  export let event: NDKEvent;
  export let autoFetch = true;
</script>

<ReactionTrigger {event} targetType="note" {autoFetch} />
