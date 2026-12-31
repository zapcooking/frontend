<script lang="ts">
  import { decode } from '@gandlaf21/bolt11-decode';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import ZapIcon from './icons/ZapIcon.svelte';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import QrCodeIcon from 'phosphor-svelte/lib/QrCode';
  import { qr } from '@svelte-put/qr/svg';
  import { onDestroy } from 'svelte';
  import type { Readable } from 'svelte/store';
  import { sendPayment } from '$lib/wallet';
  import { payer, paysInApp, standInNotice } from '$lib/wallet/payer';
  import { lightningService } from '$lib/lightningService';
  import { fromError, PENDING_MESSAGE, type PaymentResult } from '$lib/wallet/paymentOutcome';
  import { showToast } from '$lib/toast';
  import { hapticSuccess } from '$lib/haptics';
  import { MAX_ONE_TAP_ZAP_AMOUNT } from '$lib/autoZapSettings';
  import { ndk, userPublickey } from '$lib/nostr';
  import { profileFor, type ProfileState } from '$lib/profileStore';
  import { canOfferZapToProfile } from '$lib/zapOffer';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { fetchEngagement } from '$lib/engagementCache';
  import { sendZapAmount } from '$lib/oneTapZap';
  import {
    EXPIRED_MESSAGE,
    SEND_ZAP_LABEL,
    ZAP_INSTEAD_ARM_MS,
    canOfferZapInstead,
    invoiceRefusal,
    invoiceRefusalMessage,
    zapInsteadLabel,
    zapInsteadNeedsConfirm,
    zapInsteadOutcome,
    zapInsteadTap
  } from '$lib/zapInstead';

  export let invoice: string;
  /**
   * The note carrying the invoice. Its author and id are where "Zap N sats
   * instead" goes; without it (a draft preview, a quoted note) the card
   * only pays.
   */
  export let event: NDKEvent | undefined = undefined;

  // --- decode ---
  let amountSats: number | null = null;
  let description: string | null = null;
  let isExpired = false;
  let decodeError = false;
  let expiresAt = 0;

  try {
    const decoded = decode(invoice.toLowerCase().replace(/^lightning:/i, ''));
    const amountSection = decoded.sections.find((s: any) => s.name === 'amount');
    if (amountSection?.value) amountSats = Math.floor(Number(amountSection.value) / 1000);
    const descSection = decoded.sections.find((s: any) => s.name === 'description');
    description = descSection?.value ?? null;
    // Coerce to Number: bolt11-decode section values can be strings, and
    // `string + string` would concatenate and mis-flag expiry.
    const ts = Number(decoded.sections.find((s: any) => s.name === 'timestamp')?.value ?? 0);
    const exp = Number(decoded.sections.find((s: any) => s.name === 'expiry')?.value ?? 3600);
    if (Number.isFinite(ts) && Number.isFinite(exp)) {
      expiresAt = ts + exp;
      isExpired = Math.floor(Date.now() / 1000) > expiresAt;
    }
  } catch {
    decodeError = true;
  }

  // --- wallet ---
  $: hasWallet = $payer !== null;

  // --- pay state ---
  let paying = false;
  let paySuccess = false;
  /** It may still go through: it isn't offered again, and neither is a zap instead. */
  let payPending = false;
  // The card's error line ('' hides it): a refusal the card answers itself,
  // or a zap that did not go through.
  let payError = '';

  // --- zap instead ---
  // Offered once the invoice can no longer be paid: expired when the card
  // rendered, or the wallet refused it as already paid.
  let fallbackRevealed = false;
  // A zap with no second try — it may still complete, or the author cannot
  // take it — puts the offer away for good.
  let fallbackDismissed = false;
  let zapArmed = false;
  let zapBusy = false;
  let zapping = false;
  let zapped = false;
  let armTimer: ReturnType<typeof setTimeout> | null = null;

  let authorProfile: Readable<ProfileState> | null = null;
  $: authorProfile = event?.pubkey ? profileFor(event.pubkey) : null;
  $: canZapInstead = canOfferZapInstead({
    amountSats,
    note: event,
    viewerPubkey: $userPublickey,
    // The zap pays in place through the zap path: an in-app wallet or WebLN.
    canPay: $paysInApp,
    authorZappable: canOfferZapToProfile($authorProfile)
  });
  $: zapNeedsConfirm = zapInsteadNeedsConfirm(amountSats ?? 0, MAX_ONE_TAP_ZAP_AMOUNT);
  $: showFallback =
    canZapInstead &&
    !paySuccess &&
    !zapped &&
    !payPending &&
    !fallbackDismissed &&
    (isExpired || fallbackRevealed);

  function markExpired() {
    isExpired = true;
    payError = EXPIRED_MESSAGE;
  }

  function reportPayFailure(result: PaymentResult) {
    if (result.status === 'pending') {
      payPending = true;
      payError = PENDING_MESSAGE;
      return;
    }
    const refusal = invoiceRefusal(result);
    if (refusal === 'expired') {
      markExpired();
      return;
    }
    if (refusal) {
      payError = invoiceRefusalMessage(refusal);
      fallbackRevealed = true;
      return;
    }
    showToast('error', result.error || 'Payment failed');
  }

  async function pay() {
    if (isExpired || paying || paySuccess || payPending || zapped || !hasWallet) return;
    payError = '';
    fallbackRevealed = false;
    fallbackDismissed = false;
    clearArmTimer();
    zapArmed = false;
    // The card judged the invoice when it rendered; it can have expired since.
    if (expiresAt && Math.floor(Date.now() / 1000) > expiresAt) {
      markExpired();
      return;
    }
    paying = true;
    // The card doesn't name the wallet, so say when it isn't the one they picked.
    const notice = standInNotice();
    if (notice) showToast('info', notice, 6000);
    try {
      if (!$paysInApp) {
        // Bitcoin Connect pays in its own window.
        await lightningService.launchPayment({
          invoice,
          onPaid: () => (paySuccess = true),
          onCancelled: () => {}
        });
        return;
      }
      const result = await sendPayment(invoice);
      if (result.success) {
        paySuccess = true;
      } else {
        reportPayFailure(result);
      }
    } catch (e) {
      reportPayFailure(fromError(e));
    } finally {
      paying = false;
    }
  }

  function clearArmTimer() {
    if (armTimer) {
      clearTimeout(armTimer);
      armTimer = null;
    }
  }

  async function zapInstead() {
    const sats = amountSats ?? 0;
    const tap = zapInsteadTap(
      { amountSats: sats, busy: zapBusy, armed: zapArmed },
      MAX_ONE_TAP_ZAP_AMOUNT
    );
    if (tap === 'ignore') return;
    if (tap === 'arm') {
      // A large zap: the first tap only arms it, and the arm lapses.
      zapArmed = true;
      clearArmTimer();
      armTimer = setTimeout(() => (zapArmed = false), ZAP_INSTEAD_ARM_MS);
      return;
    }
    clearArmTimer();
    zapArmed = false;
    zapBusy = true;
    try {
      payError = '';
      // The zap is signed by the viewer: signed out, sign in first.
      if (!(await requireAuth({ kind: 'zap', reason: 'Sign in to zap as you' }))) return;
      if (!event) return;
      zapping = true;
      const outcome = zapInsteadOutcome(await sendZapAmount(event, sats));
      if (outcome.kind === 'completed') {
        zapped = true;
        hapticSuccess();
        showToast('success', `⚡ Sent ${sats.toLocaleString()} sats`);
      } else {
        payError = outcome.message;
        // A zap that may still complete is never offered again, and neither
        // is one the author cannot take.
        fallbackDismissed = outcome.kind === 'pending' || !outcome.retry;
      }
      // The note's zap total and its animation read the engagement store,
      // as for any other zap.
      fetchEngagement($ndk, event, $userPublickey);
    } finally {
      zapping = false;
      zapBusy = false;
    }
  }

  onDestroy(clearArmTimer);

  function copyInvoice(e: MouseEvent) {
    e.stopPropagation();
    navigator.clipboard.writeText(invoice);
    showToast('success', 'Copied');
  }

  // --- QR popup ---
  let showQr = false;
  function toggleQr(e: MouseEvent) {
    e.stopPropagation();
    showQr = !showQr;
  }
</script>

{#if !decodeError}
  <div class="ln-card" class:ln-expired={isExpired && !zapped}>
    <!-- Header -->
    <div class="ln-header">
      <div class="ln-title">
        <ZapIcon size={16} weight="fill" class="ln-bolt" />
        <span>Lightning Invoice</span>
      </div>
      {#if zapped}
        <span class="ln-badge ln-badge--paid">Zapped ✓</span>
      {:else if isExpired}
        <span class="ln-badge ln-badge--expired">Expired</span>
      {:else if paySuccess}
        <span class="ln-badge ln-badge--paid">Paid ✓</span>
      {/if}
    </div>

    <!-- Amount -->
    <div class="ln-amount" class:ln-amount--expired={isExpired && !zapped}>
      {#if amountSats !== null}
        {amountSats.toLocaleString()} sats
      {:else}
        Any amount
      {/if}
    </div>

    <!-- Description -->
    {#if description}
      <div class="ln-description">{description}</div>
    {/if}

    <!-- Actions -->
    <div class="ln-actions">
      <button class="ln-icon-btn" on:click={copyInvoice} title="Copy invoice" aria-label="Copy invoice">
        <CopyIcon size={18} />
      </button>

      <button
        class="ln-pay-btn"
        class:ln-pay-btn--disabled={isExpired || paySuccess || payPending || zapped || !hasWallet}
        disabled={isExpired || paySuccess || payPending || zapped || paying || zapBusy || !hasWallet}
        title={!hasWallet && !isExpired && !paySuccess && !zapped ? 'Connect a wallet to pay' : undefined}
        on:click|stopPropagation={pay}
      >
        {#if paying}
          <span class="ln-spinner"></span> Paying…
        {:else if paySuccess}
          ✓ Paid
        {:else if payPending}
          Pending
        {:else if zapped}
          ✓ Zapped
        {:else if isExpired}
          <ZapIcon size={15} weight="fill" /> Expired
        {:else}
          <ZapIcon size={15} weight="fill" /> Pay
        {/if}
      </button>

      <button
        class="ln-icon-btn"
        class:ln-icon-btn--active={showQr}
        on:click={toggleQr}
        title="Show QR"
        aria-label="Show QR code"
      >
        <QrCodeIcon size={18} />
      </button>
    </div>

    {#if payError}
      <div class="ln-error">{payError}</div>
    {/if}

    <!-- The invoice can no longer be paid: zap the author the same amount instead -->
    {#if showFallback}
      <button
        type="button"
        class="ln-zap-fallback"
        class:ln-zap-fallback--confirm={zapNeedsConfirm && !zapArmed && !zapBusy}
        disabled={zapBusy}
        on:click|stopPropagation|preventDefault={zapInstead}
      >
        {#if zapping}
          <span class="ln-spinner"></span> Zapping…
        {:else if zapArmed}
          {SEND_ZAP_LABEL}
        {:else}
          {zapInsteadLabel(amountSats ?? 0)}
        {/if}
      </button>
    {/if}

    <!-- Inline QR -->
    {#if showQr}
      <div class="ln-qr-inline">
        <div class="ln-qr-inner">
          <svg use:qr={{ data: invoice.toUpperCase() }} style="color: black; width: 192px; height: 192px;"></svg>
        </div>
        <p class="ln-qr-hint">Scan to pay</p>
      </div>
    {/if}
  </div>
{:else}
  <!-- Decode failed (e.g. a false-positive regex match). Fall back to the raw
       text so note content is never silently dropped. -->
  <span class="ln-invalid">{invoice}</span>
{/if}

<style>
  .ln-card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.875rem 1rem;
    border-radius: 0.875rem;
    border: 1px solid color-mix(in srgb, var(--color-primary) 40%, transparent);
    background-color: var(--color-bg-secondary);
    margin: 0.5rem 0;
    max-width: 480px;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-primary) 15%, transparent);
  }
  .ln-expired {
    border-color: color-mix(in srgb, var(--color-caption) 40%, transparent);
    box-shadow: none;
  }

  /* Header */
  .ln-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .ln-title {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-weight: 600;
    font-size: 0.875rem;
    color: var(--color-text-primary);
  }
  :global(.ln-bolt) {
    color: var(--color-primary);
  }
  .ln-badge {
    font-size: 0.75rem;
    font-weight: 600;
    border-radius: 0.375rem;
    padding: 0.125rem 0.5rem;
  }
  .ln-badge--expired { color: var(--color-danger); }
  .ln-badge--paid { color: #22c55e; }

  /* Amount */
  .ln-amount {
    font-size: 1.5rem;
    font-weight: 700;
    color: var(--color-primary);
    line-height: 1.2;
  }
  .ln-amount--expired {
    opacity: 0.5;
  }

  /* Description */
  .ln-description {
    font-size: 0.875rem;
    color: var(--color-text-secondary);
    word-break: break-word;
  }

  /* Actions */
  .ln-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.25rem;
  }
  .ln-icon-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 50%;
    border: none;
    background-color: var(--color-input-bg);
    color: var(--color-caption);
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 0.15s, color 0.15s;
  }
  .ln-icon-btn:hover {
    color: var(--color-text-primary);
  }
  .ln-pay-btn {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    height: 2.25rem;
    border-radius: 9999px;
    border: none;
    background-color: var(--color-action);
    color: var(--color-on-action);
    font-weight: 600;
    font-size: 0.9rem;
    cursor: pointer;
    transition: opacity 0.15s;
  }
  .ln-pay-btn:hover:not(.ln-pay-btn--disabled) {
    opacity: 0.85;
  }
  .ln-pay-btn--disabled {
    background-color: var(--color-input-bg);
    color: var(--color-caption);
    cursor: default;
  }
  .ln-spinner {
    width: 0.875rem;
    height: 0.875rem;
    border: 2px solid color-mix(in srgb, currentColor 30%, transparent);
    border-top-color: currentColor;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Error line */
  .ln-error {
    font-size: 0.8rem;
    line-height: 1.4;
    color: var(--color-danger);
    word-break: break-word;
  }

  /* "Zap N sats instead": the Pay styling, full width under the action row */
  .ln-zap-fallback {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    width: 100%;
    min-height: 2.25rem;
    padding: 0.375rem 0.875rem;
    border: none;
    border-radius: 9999px;
    background-color: var(--color-action);
    color: var(--color-on-action);
    font-weight: 600;
    font-size: 0.9rem;
    text-align: center;
    cursor: pointer;
    transition: opacity 0.15s;
  }
  .ln-zap-fallback:hover:not(:disabled) {
    opacity: 0.85;
  }
  /* A zap that needs a confirm is outlined until the first tap arms it */
  .ln-zap-fallback--confirm {
    background-color: transparent;
    color: var(--color-primary);
    border: 1px solid var(--color-primary);
  }
  .ln-zap-fallback--confirm:hover:not(:disabled) {
    opacity: 1;
    background-color: color-mix(in srgb, var(--color-primary) 10%, transparent);
  }
  .ln-zap-fallback:disabled {
    opacity: 0.65;
    cursor: default;
  }

  /* Inline QR */
  .ln-qr-inline {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.75rem;
    border-top: 1px solid color-mix(in srgb, var(--color-input-border) 60%, transparent);
  }
  .ln-qr-inner {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: white;
    border-radius: 0.75rem;
    padding: 0.625rem;
  }
  .ln-qr-inner svg {
    display: block;
    width: 192px;
    height: 192px;
  }
  .ln-qr-hint {
    font-size: 0.75rem;
    color: var(--color-caption);
  }
  .ln-icon-btn--active {
    background-color: color-mix(in srgb, var(--color-primary) 15%, var(--color-input-bg));
    color: var(--color-primary);
  }

  /* Fallback when the invoice can't be decoded — render raw text inline. */
  .ln-invalid {
    word-break: break-all;
  }
</style>
