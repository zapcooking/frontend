<script lang="ts">
  /** The round badge after a member's name. Shows nothing for anyone else. */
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

  /** The badge, and the pan and check on it. */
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
      <circle cx="12" cy="12" r="11.4" {fill} />
      <g stroke={mark} stroke-linecap="round" stroke-linejoin="round">
        <!-- Check -->
        <path d="M7.2 8.4 L9.6 10.8 L14.2 5.6" stroke-width="2.2" />
        <!-- Pan: rim and handle -->
        <path d="M4.6 13.6 H15 L20 12.6" stroke-width="1.9" />
      </g>
      <!-- Pan: bowl -->
      <path
        d="M4.7 13.6 H14.9 C14.9 16.9 13.4 18.4 11.4 18.4 H8.2 C6.2 18.4 4.7 16.9 4.7 13.6Z"
        fill={mark}
      />
    </svg>
  </span>
{/if}
