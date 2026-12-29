<script lang="ts">
  import { onDestroy } from 'svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import ArrowClockwiseIcon from 'phosphor-svelte/lib/ArrowClockwise';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import EyeClosedIcon from 'phosphor-svelte/lib/EyeClosed';
  import DenominatedBalance from './DenominatedBalance.svelte';
  import Spinner from './Spinner.svelte';
  import {
    balanceVisible,
    openWallet,
    refreshBalance,
    toggleBalanceVisibility,
    walletBalance,
    walletConnected,
    walletLoading,
    walletRestoring,
    wallets,
    walletSetupCheckPending
  } from '$lib/wallet';
  import { payer } from '$lib/wallet/payer';
  import {
    readWeblnBalance,
    weblnBalance,
    weblnBalanceLoading,
    weblnConnected,
    weblnWalletName
  } from '$lib/wallet/webln';
  import {
    bitcoinConnectEnabled,
    bitcoinConnectWalletInfo,
    bitcoinConnectBalance,
    bitcoinConnectBalanceLoading,
    refreshBitcoinConnectBalance
  } from '$lib/wallet/bitcoinConnect';
  import { displayCurrency } from '$lib/currencyStore';
  import { stableBalance, sparkSyncing } from '$lib/spark';
  import { formatStableBalance } from '$lib/spark/format';

  // Sidebar sibling of the old header mini wallet: a balance card in the
  // spirit of the mobile app's wallet panel — tap the card to open the
  // wallet, with hide/show and refresh kept within the card itself.
  // Switching/disconnecting wallets stays in the wallet modal.

  /** Run just before the wallet modal opens (the mobile nav drawer
      closes itself here first — it stacks above the modal's z-index). */
  export let onBeforeOpen: (() => void) | undefined = undefined;

  $: bcConnected = $bitcoinConnectEnabled && $bitcoinConnectWalletInfo.connected;
  // A wallet present in the store but not yet (re)connected — e.g. an
  // encrypted envelope still awaiting decrypt — is still a wallet: the
  // card must not offer setup while one exists.
  $: hasWallet = $walletConnected || $weblnConnected || bcConnected || $wallets.length > 0;
  // True from login until the "does this account have a wallet?" check
  // settles (autoRestoreWalletAtLogin clears it on every outcome) or an
  // actual restore is in flight.
  $: checkPending = $walletRestoring || $walletSetupCheckPending;

  // The balance is of the wallet that pays (see $lib/wallet/payer).
  $: balanceSats =
    $payer === 'webln'
      ? $weblnBalance
      : $payer === 'bitcoin-connect'
        ? $bitcoinConnectBalance
        : $walletBalance;
  $: balanceLoading =
    $payer === 'webln'
      ? $weblnBalanceLoading
      : $payer === 'bitcoin-connect'
        ? $bitcoinConnectBalanceLoading
        : $walletLoading;
  // A balance that never came. Between reads there are short gaps, so it takes a while to say so.
  let gaveUp = false;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  $: waitFor(unknown && !checking && !checkPending);
  function waitFor(idle: boolean) {
    clearTimeout(giveUp);
    gaveUp = false;
    if (idle) giveUp = setTimeout(() => (gaveUp = true), 10_000);
  }
  onDestroy(() => clearTimeout(giveUp));
  // A browser wallet asks before sharing its balance. Until then, say which it is.
  $: nameOnly = $payer === 'webln' && $weblnBalance === null && !$weblnBalanceLoading;

  // Mirror WalletPanel's showStableBalanceAsPrimary: USDB is the primary
  // balance when the user has enabled it (even at $0.00) or when any
  // USDB is held. Embedded (Spark) wallets only.
  $: showStableBalance =
    $payer === 'spark' &&
    ($stableBalance.active || $stableBalance.balance > 0n);

  $: unknown = showStableBalance ? !!$stableBalance.unsure : balanceSats === null;
  $: checking = balanceLoading || ($payer === 'spark' && $sparkSyncing);
  $: waiting = unknown && $balanceVisible && !gaveUp;

  $: unitLabel = $displayCurrency === 'SATS' ? 'sats' : $displayCurrency;

  function open() {
    onBeforeOpen?.();
    openWallet(hasWallet ? 'main' : 'setup');
  }

  async function handleRefresh() {
    if ($payer === 'webln') {
      await readWeblnBalance('press');
      return;
    }
    if ($payer === 'bitcoin-connect') {
      await refreshBitcoinConnectBalance();
      return;
    }
    // User-triggered: fail fast on a dead NWC wallet (single attempt).
    await refreshBalance(false, { fastFailNwc: true });
  }
</script>

<!-- One interactive element per control: the card itself is a real
     <button> that opens the wallet, and the eye/refresh actions are
     native buttons OUTSIDE it (siblings, absolutely positioned over the
     card's top-right). A clickable div with role="button" wrapping
     nested <button>s both traps keyboard events (Enter on the actions
     bubbled to the card and opened the wallet) and fails the
     nested-interactive-content ARIA rule. -->
<div class="sidebar-wallet-wrap">
  <button
    type="button"
    class="sidebar-wallet-card rounded-2xl"
    aria-label={hasWallet ? 'Open wallet' : checkPending ? 'Wallet' : 'Set up a wallet'}
    on:click={open}
  >
    {#if checkPending}
      <!-- Check/restore in flight: keep the card's silhouette with a
           spinner and a label instead of implying "Set up a Wallet" before
           the answer is known (a restoring wallet is on its way back
           from the user's backup). -->
      <div class="flex items-center gap-2.5 px-3 py-2.5" aria-live="polite">
        <div class="wallet-orb">
          <LightningIcon size={13} weight="fill" class="text-white" />
        </div>
        <Spinner />
        <span class="text-sm font-medium truncate">
          {$walletRestoring ? 'Restoring wallet' : 'Checking wallet'}
        </span>
      </div>
    {:else if hasWallet}
      <div class="flex items-center gap-2 px-2.5 py-2">
        <div class="flex items-center gap-2.5 min-w-0 flex-1">
          <div class="wallet-orb flex-shrink-0">
            <LightningIcon size={13} weight="fill" class="text-white" />
          </div>
          <div class="min-w-0 leading-tight">
            {#if nameOnly}
              <div class="balance-line"><span class="truncate">{$weblnWalletName}</span></div>
            {:else if waiting}
              <div class="flex"><Spinner size="16px" label="Loading balance" /></div>
            {:else if showStableBalance}
              <div class="balance-line" class:pulse={checking}>
                {#if $balanceVisible && unknown}
                  --
                {:else if $balanceVisible}
                  ${formatStableBalance($stableBalance.balance, $stableBalance.decimals)}
                  {$stableBalance.label}
                {:else}
                  $••• {$stableBalance.label}
                {/if}
              </div>
            {:else}
              <div class="balance-line" class:pulse={checking}>
                <DenominatedBalance
                  sats={balanceSats}
                  visible={$balanceVisible}
                  unknown={gaveUp}
                />
                <span class="unit-label">{unitLabel}</span>
              </div>
            {/if}
          </div>
        </div>
        <!-- Spacer reserves the actions' corner so the balance never
             slides under them. -->
        <div class="card-actions-spacer" aria-hidden="true"></div>
      </div>
    {:else}
      <div class="flex items-center gap-2.5 px-3 py-2.5">
        <div class="wallet-orb flex-shrink-0">
          <LightningIcon size={13} weight="fill" class="text-white" />
        </div>
        <span class="text-sm font-medium truncate">Set up a Wallet</span>
      </div>
    {/if}
  </button>

  {#if !checkPending && hasWallet}
    <div class="card-actions">
      <button
        type="button"
        class="card-action"
        title={$balanceVisible ? 'Hide balance' : 'Show balance'}
        aria-label={$balanceVisible ? 'Hide balance' : 'Show balance'}
        on:click={toggleBalanceVisibility}
      >
        {#if $balanceVisible}
          <EyeClosedIcon size={14} weight="bold" />
        {:else}
          <EyeIcon size={14} weight="bold" />
        {/if}
      </button>
      <button
        type="button"
        class="card-action"
        title="Refresh balance"
        aria-label="Refresh balance"
        disabled={balanceLoading}
        on:click={handleRefresh}
      >
        <span class:animate-spin={balanceLoading}>
          <ArrowClockwiseIcon size={14} weight="bold" />
        </span>
      </button>
    </div>
  {/if}
</div>

<style>
  /* Wrapper positions the sibling action buttons over the card's
     top-right corner. The card is a real <button>; the actions are its
     siblings, not children, so keyboard events never cross streams. */
  .sidebar-wallet-wrap {
    position: relative;
  }

  /* Card follows the old header pill's material (input-bg + hairline
     border) so it reads as a tappable chip inside the sidebar column.
     Dark mode swaps to the amber-tinted pill treatment the header used,
     picking up the brand colour from the lightning orb. */
  .sidebar-wallet-card {
    display: block;
    width: 100%;
    text-align: left;
    background-color: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
    cursor: pointer;
    transition:
      background-color 140ms ease,
      border-color 140ms ease,
      transform 140ms ease;
    outline: none;
  }
  .sidebar-wallet-card:hover {
    border-color: color-mix(in srgb, var(--color-primary) 45%, transparent);
  }
  .sidebar-wallet-card:active {
    transform: scale(0.98);
  }
  .sidebar-wallet-card:focus-visible {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 35%, transparent);
  }
  :global(.dark) .sidebar-wallet-card {
    background-color: var(--color-bg-secondary) !important;
    border-color: color-mix(in srgb, var(--color-primary) 35%, transparent) !important;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-primary) 8%, transparent);
  }
  :global(.dark) .sidebar-wallet-card:focus-visible {
    box-shadow:
      inset 0 0 0 1px color-mix(in srgb, var(--color-primary) 8%, transparent),
      0 0 0 2px color-mix(in srgb, var(--color-primary) 35%, transparent);
  }

  /* Amber gradient orb behind the lightning bolt — the wallet brand
     mark shared with the mobile app's balance card. */
  .wallet-orb {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 999px;
    background: linear-gradient(135deg, #d43f00, #ea580c);
    flex-shrink: 0;
  }

  /* Balance number + unit on one baseline-aligned row. Baseline (not
     center) matters here: center-alignment lifts the unit's caps ~1px
     off the number's baseline and reads as "SATS too high". The hidden
     mask is "•••" — bullet dots whose ink centers sit at the same
     height above the baseline as digits, so the hidden row keeps the
     visible row's alignment without any optical correction. Flex (not
     inline) so the unit can't wrap under the number; the row clips
     rather than grows if a value is ever too wide for the card. */
  .balance-line {
    display: flex;
    align-items: baseline;
    gap: 4px;
    font-size: 13px;
    font-weight: 700;
    line-height: 1.1;
    white-space: nowrap;
    overflow: hidden;
  }
  /* Known, and being checked again. */
  .pulse {
    animation: balance-pulse 1.1s ease-in-out infinite;
  }
  @keyframes balance-pulse {
    0%,
    100% {
      opacity: 0.35;
    }
    50% {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
      opacity: 0.55;
    }
  }
  .unit-label {
    font-size: 10px;
    color: var(--color-caption);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    flex-shrink: 0;
  }

  .card-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 999px;
    color: var(--color-caption);
    background: transparent;
    border: 0;
    cursor: pointer;
    transition:
      background-color 140ms ease,
      color 140ms ease;
  }
  .card-action:hover {
    background-color: color-mix(in srgb, var(--color-primary) 12%, transparent);
    color: var(--color-text-primary);
  }
  .card-action:disabled {
    opacity: 0.5;
    cursor: default;
  }

  /* Sibling action cluster: pinned to the card's right edge, vertically
     centered on the balance row. Transparent hit-area between the
     buttons so they read as part of the card, but clicks land on the
     buttons, never the card beneath. */
  .card-actions {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    right: 6px;
    display: flex;
    align-items: center;
  }

  /* Reserves the actions' width inside the card row so a long balance
     truncates before sliding under the buttons. */
  .card-actions-spacer {
    width: 62px;
    flex-shrink: 0;
  }
</style>
