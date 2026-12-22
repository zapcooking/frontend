<!--
  The two answers to "the invoice is for another amount than the offer
  showed". They appear when the service replies, so a tap may already be on
  its way: see deliberatePress.
-->
<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import Button from '../Button.svelte';
  import { deliberatePress } from '$lib/deliberatePress';
  import { formatOfferSats } from '$lib/clink/payOffer';

  export let msats: number;

  const dispatch = createEventDispatcher<{ cancel: void; pay: void }>();
</script>

<div class="flex justify-center gap-2">
  <Button variant="secondary" on:click={() => dispatch('cancel')}>Cancel</Button>
  <button
    type="button"
    class="rounded-full whitespace-nowrap px-4 py-2.5 font-semibold transition duration-300 bg-action text-on-action hover:bg-action-hover aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
    use:deliberatePress={() => dispatch('pay')}
  >
    Pay {formatOfferSats(msats)} sats
  </button>
</div>
