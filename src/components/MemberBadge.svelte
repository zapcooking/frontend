<script lang="ts">
  /** The chef hat after a member's name. Shows nothing for anyone else. */
  import { onDestroy } from 'svelte';
  import {
    getMembershipLabel,
    membershipStatusMap,
    queueMembershipLookup,
    type MembershipStatus
  } from '$lib/stores/membershipStatus';

  export let pubkey: string;
  export let size: number = 18;

  let membershipMap: Record<string, MembershipStatus> = {};

  const unsubscribe = membershipStatusMap.subscribe((value) => {
    membershipMap = value;
  });

  $: normalizedPubkey = String(pubkey || '')
    .trim()
    .toLowerCase();
  $: status = membershipMap[normalizedPubkey];
  $: isActiveMember = Boolean(status?.active);
  $: tooltipLabel = getMembershipLabel(status?.tier || 'unknown');
  $: [fill, mark] = colors(status?.tier);

  /** The hat, and the check and band on it. */
  function colors(tier: string | undefined): [string, string] {
    if (tier === 'founders') return ['#F5B800', '#33201A'];
    if (tier === 'pro_kitchen') return ['#8B5CF6', '#FFFFFF'];
    return ['#EC4700', '#FFFFFF'];
  }

  // Membership lookup goes through the debounced queue ONLY — see
  // Avatar.svelte for why the extra onMount getMembership() call was removed
  // (it bypassed batching and fired one request per mounted badge).
  $: if (normalizedPubkey) {
    queueMembershipLookup(normalizedPubkey);
  }

  onDestroy(() => {
    unsubscribe();
  });
</script>

{#if isActiveMember}
  <span title={tooltipLabel} style="display: inline-flex; vertical-align: middle; flex-shrink: 0;">
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label={tooltipLabel}
      role="img"
    >
      <path
        d="M5.6 20.6 V14.4 A5.2 5.2 0 0 1 6.6 4.9 A5.9 5.9 0 0 1 17.4 4.9 A5.2 5.2 0 0 1 18.4 14.4 V20.6 A1.2 1.2 0 0 1 17.2 21.8 H6.8 A1.2 1.2 0 0 1 5.6 20.6Z"
        {fill}
      />
      <g stroke={mark}>
        <!-- Check -->
        <path
          d="M8 11 L10.9 13.9 L16.2 8"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <!-- Hat band -->
        <path d="M5.6 18.2 H18.4" stroke-width="1.3" />
      </g>
    </svg>
  </span>
{/if}
