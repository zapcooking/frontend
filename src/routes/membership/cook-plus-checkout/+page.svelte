<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { userPublickey } from '$lib/nostr';
  import { page } from '$app/stores';
  import { lightningService } from '$lib/lightningService';

  type PaymentMethod = 'stripe' | 'lightning';

  let paymentMethod: PaymentMethod = 'stripe';
  let loading = false;
  let error: string | null = null;
  let lightningInvoice: string | null = null;
  let paymentHash: string | null = null;
  let receiveRequestId: string | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let paymentConfirmed = false;

  $: isLoggedIn = $userPublickey && $userPublickey.length > 0;

  // Read billing period from URL query param
  $: periodParam = $page.url.searchParams.get('period');
  $: selectedPeriod = periodParam === 'monthly' ? 'monthly' as const : 'annual' as const;

  // Cook+ pricing (dynamic based on period)
  $: COOK_PLUS_PRICE_USD = selectedPeriod === 'annual' ? 49 : 4.99;

  // Billing disclosure. It has to track BOTH the period and the payment method,
  // because the two paths are different products: card is a Stripe subscription
  // (`mode: 'subscription'` at stripeService.server.ts:96, with a recurring
  // year/month interval at :89-91) and renews on its own; Lightning buys a fixed
  // term (api/membership/strike-webhook/+server.ts:123 -> registerMember with
  // paymentMethod 'lightning_strike', which sets subscriptionMonths 12 or 1 at
  // memberRegistration.server.ts:57-61) with no
  // subscription behind it, so it lapses. One hardcoded line cannot be true for both.
  // Deliberately no dollar amount here: the price is already on screen in
  // .checkout-price, and stripeService sets `allow_promotion_codes: true`, so a
  // code entered on Stripe's hosted page can change what's actually charged.
  $: billingTermNoun = selectedPeriod === 'annual' ? 'year' : 'month';

  // Dynamic Bitcoin pricing (fetched from API)
  let bitcoinPriceLoading = true;
  let bitcoinPriceError: string | null = null;
  let discountedUsdAmount: number | null = null;
  let amountSats: number | null = null;
  let discountPercent = 5;

  // Promo code (Lightning only). The apply-promo endpoint recomputes the
  // FULL effective price (promo stacked with the 5% BTC discount) and returns
  // amountSats + totalDiscountPercent. We bind the Lightning card's USD, sats,
  // AND badge to those figures so the price and the badge can never disagree.
  // discountedUsdAmount / amountSats / discountPercent are the single source of
  // truth for what's displayed; applying/clearing a code rewrites all three.
  let promoCode = '';
  let promoApplying = false;
  let promoError: string | null = null;
  let appliedPromo: { code: string; label: string } | null = null;

  function promoErrorMessage(code: string | undefined): string {
    switch (code) {
      case 'expired': return 'This code has expired.';
      case 'wrong_scope': return "This code isn't valid for this membership.";
      case 'invalid_for_scope': return "This code can't be applied here.";
      case 'disabled': return 'Promo codes are currently unavailable.';
      default: return 'Invalid promo code.';
    }
  }

  async function applyPromoCode() {
    const code = promoCode.trim();
    if (!code) return;
    promoApplying = true;
    promoError = null;
    try {
      const response = await fetch('/api/membership/apply-promo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, tier: 'cook', period: selectedPeriod })
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        appliedPromo = null;
        promoError = promoErrorMessage(data.error);
        return;
      }
      appliedPromo = { code: data.code, label: data.label };
      // Drive the card from the promo-adjusted totals so price/sats/badge agree.
      discountedUsdAmount = data.discountedUsd;
      amountSats = data.amountSats;
      discountPercent = data.totalDiscountPercent;
    } catch {
      appliedPromo = null;
      promoError = 'Could not validate code. Please try again.';
    } finally {
      promoApplying = false;
    }
  }

  function clearPromo() {
    appliedPromo = null;
    promoCode = '';
    promoError = null;
    // Restore the base (5%-only) Lightning quote.
    fetchBitcoinPriceQuote();
  }

  onMount(() => {
    if (!browser) return;
    
    // Redirect to login if not logged in. Carry the query string, not just the
    // path: `?period` is the billing choice the member already made on
    // /membership, and dropping it returns them to the `annual` fallback at
    // :23-24 — a different price than the one they clicked.
    if (!isLoggedIn) {
      goto('/login?redirect=' + encodeURIComponent($page.url.pathname + $page.url.search));
    }

    // Check for payment success (Stripe)
    const paymentStatus = $page.url.searchParams.get('payment');
    const sessionId = $page.url.searchParams.get('session_id');
    
    if (paymentStatus === 'success' && sessionId) {
      goto(`/membership/confirmation?tier=cook&payment_method=stripe&session_id=${sessionId}`);
    }
    
    // Fetch Bitcoin price quote
    fetchBitcoinPriceQuote();
  });
  
  async function fetchBitcoinPriceQuote() {
    bitcoinPriceLoading = true;
    bitcoinPriceError = null;
    
    try {
      const response = await fetch(`/api/membership/bitcoin-price-quote?tier=cook&period=${selectedPeriod}`);
      
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to fetch Bitcoin price');
      }
      
      const data = await response.json();
      discountedUsdAmount = data.discountedUsdAmount;
      amountSats = data.amountSats;
      discountPercent = data.discountPercent;
      
    } catch (err) {
      console.error('[Cook+ Checkout] Bitcoin price error:', err);
      bitcoinPriceError = err instanceof Error ? err.message : 'Failed to fetch Bitcoin price';
      // Set fallback values
      discountedUsdAmount = COOK_PLUS_PRICE_USD * 0.95;
      amountSats = null;
    } finally {
      bitcoinPriceLoading = false;
    }
  }

  async function proceedToCheckout() {
    if (!browser || !isLoggedIn) {
      error = 'Please log in to continue';
      return;
    }
    
    if (paymentMethod === 'stripe') {
      await proceedWithStripe();
    } else {
      await proceedWithLightning();
    }
  }

  async function proceedWithStripe() {
    loading = true;
    error = null;

    try {
      const baseUrl = window.location.origin;
      const successUrl = `${baseUrl}/membership/cook-plus-checkout?payment=success&session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${baseUrl}/membership/cook-plus-checkout?payment=canceled`;

      console.log('[Cook+ Checkout] Creating Stripe session...');
      const response = await fetch('/api/stripe/create-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tier: 'cook',
          period: selectedPeriod,
          successUrl,
          cancelUrl,
          customerEmail: undefined,
          pubkey: $userPublickey,
        }),
      });

      if (!response.ok) {
        let errorMessage = 'Failed to create checkout session';
        try {
          const data = await response.json();
          errorMessage = data.error || errorMessage;
          if (data.hint) {
            errorMessage += ` (${data.hint})`;
          }
        } catch (parseError) {
          const text = await response.text();
          errorMessage = `Server error: ${response.status} ${response.statusText}`;
          console.error('[Cook+ Checkout] Error response:', text);
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      console.log('[Cook+ Checkout] Session created, redirecting to Stripe...');
      
      if (!data.url) {
        throw new Error('No checkout URL returned from server');
      }

      window.location.href = data.url;
      
    } catch (err) {
      console.error('[Cook+ Checkout] Error:', err);
      error = err instanceof Error ? err.message : 'Failed to start checkout. Please try again.';
      loading = false;
    }
  }

  async function proceedWithLightning() {
    if (!$userPublickey) {
      error = 'Please log in to continue';
      return;
    }

    loading = true;
    error = null;
    lightningInvoice = null;
    paymentHash = null;
    receiveRequestId = null;

    try {
      console.log('[Cook+ Checkout] Creating Lightning invoice...');
      const response = await fetch('/api/membership/create-lightning-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pubkey: $userPublickey,
          tier: 'cook',
          period: selectedPeriod,
          promoCode: appliedPromo?.code,
        }),
      });

      if (!response.ok) {
        let errorMessage = 'Failed to create Lightning invoice';
        try {
          const data = await response.json();
          errorMessage = data.error || errorMessage;
        } catch (parseError) {
          errorMessage = `Server error: ${response.status} ${response.statusText}`;
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      console.log('[Cook+ Checkout] Lightning invoice created');

      lightningInvoice = data.invoice;
      paymentHash = data.paymentHash;
      receiveRequestId = data.receiveRequestId;
      // The displayed price must equal what we're actually charging. Warn if the
      // invoice's sats differ from what the card previewed before reconciling.
      if (typeof data.amountSats === 'number' && amountSats !== null && data.amountSats !== amountSats) {
        console.warn('[Cook+ Checkout] Displayed sats != invoice sats', {
          displayed: amountSats,
          invoice: data.amountSats,
          promo: appliedPromo?.code ?? null
        });
      }
      // Server is the source of truth for the charged amount — reflect any
      // promo-adjusted figures it returned.
      if (typeof data.discountedUsdAmount === 'number') discountedUsdAmount = data.discountedUsdAmount;
      if (typeof data.amountSats === 'number') amountSats = data.amountSats;

      const { setPaid } = await lightningService.launchPayment({
        invoice: data.invoice,
        verify: undefined,
        onPaid: async (response) => {
          stopPaymentPolling();
          if (!paymentConfirmed) {
            console.log('[Cook+ Checkout] Lightning payment completed, verifying...');
            await verifyLightningPayment(response.preimage || '');
          }
        },
        onCancelled: () => {
          stopPaymentPolling();
          console.log('[Cook+ Checkout] Lightning payment cancelled');
          loading = false;
          error = 'Payment cancelled';
        }
      });

      // Start polling our verify endpoint to detect external wallet payments
      startPaymentPolling(setPaid);

    } catch (err) {
      console.error('[Cook+ Checkout] Error:', err);
      error = err instanceof Error ? err.message : 'Failed to create Lightning invoice. Please try again.';
      loading = false;
    }
  }

  async function verifyLightningPayment(_preimage: string) {
    if (!receiveRequestId || !$userPublickey) {
      error = 'Missing payment information';
      loading = false;
      return;
    }

    try {
      console.log('[Cook+ Checkout] Verifying Lightning payment...');
      const response = await fetch('/api/membership/verify-lightning-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          receiveRequestId,
          paymentHash,
          pubkey: $userPublickey,
          tier: 'cook',
          period: selectedPeriod,
        }),
      });

      if (!response.ok) {
        let errorMessage = 'Failed to verify payment';
        try {
          const data = await response.json();
          errorMessage = data.error || errorMessage;
        } catch (parseError) {
          errorMessage = `Server error: ${response.status} ${response.statusText}`;
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      
      if (data.success) {
        // Build success URL with NIP-05 info if available
        const params = new URLSearchParams({
          payment_method: 'lightning',
          tier: 'cook'
        });
        if (data.nip05) {
          params.set('nip05', data.nip05);
        }
        if (data.nip05Username) {
          params.set('nip05_username', data.nip05Username);
        }
        goto(`/membership/confirmation?${params.toString()}`);
      } else {
        throw new Error('Payment verification failed');
      }

    } catch (err) {
      console.error('[Cook+ Checkout] Verification error:', err);
      error = err instanceof Error ? err.message : 'Failed to verify payment. Please contact support.';
      loading = false;
    }
  }

  function startPaymentPolling(setPaid: (response: { preimage: string }) => void) {
    pollInterval = setInterval(async () => {
      if (paymentConfirmed || !receiveRequestId || !$userPublickey) return;

      try {
        const response = await fetch('/api/membership/verify-lightning-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            receiveRequestId,
            paymentHash,
            pubkey: $userPublickey,
            tier: 'cook',
            period: selectedPeriod,
          }),
        });

        if (response.ok) {
          const data = await response.json();
          if (data.success) {
            paymentConfirmed = true;
            stopPaymentPolling();
            setPaid({ preimage: 'strike-confirmed' });
            const params = new URLSearchParams({
              payment_method: 'lightning',
              tier: 'cook'
            });
            if (data.nip05) params.set('nip05', data.nip05);
            if (data.nip05Username) params.set('nip05_username', data.nip05Username);
            goto(`/membership/confirmation?${params.toString()}`);
          }
        } else if (response.status === 402) {
          // Payment still pending; keep polling.
          return;
        } else {
          // Terminal error: stop polling and log the error.
          stopPaymentPolling();
          try {
            const errorData = await response.json();
            console.error('Lightning payment verification failed:', errorData);
          } catch {
            console.error('Lightning payment verification failed with status', response.status);
          }
        }
      } catch {
        // Network error, keep polling
      }
    }, 3000);
  }

  function stopPaymentPolling() {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  onDestroy(() => {
    stopPaymentPolling();
  });
</script>

<svelte:head>
  <title>Cook+ Membership Checkout - zap.cooking</title>
</svelte:head>

<div class="checkout-page">
  <div class="checkout-container">
    <h1>Join Cook+</h1>
    
    {#if error}
      <div class="error-message">
        {error}
      </div>
    {/if}

    <div class="checkout-card">
      <div class="checkout-header">
        <h2>Cook+ Membership</h2>
        <div class="checkout-price">
          <span class="price">{selectedPeriod === 'annual' ? '$49' : '$4.99'}</span>
          <span class="period">{selectedPeriod === 'annual' ? '/year' : '/mo'}</span>
        </div>
      </div>

      <div class="checkout-benefits">
        <h3>What you get:</h3>
        
        <!-- Premium Features -->
        <div class="benefit-section">
          <h4 class="section-header">Premium Features</h4>
          <ul class="benefit-list">
            <li>
              <span class="feature-icon">✨</span>
              <div class="feature-content">
                <span class="feature-text">Sous Chef - Extract recipes from any link, photo, or pasted text instantly</span>
                <span class="feature-subtext">Save time - let it do the work</span>
              </div>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Nourish - See how a recipe or meal scores for real food, gut health, protein and more</span>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Cheffy - Kitchen Companion, 300 messages a month</span>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Verified @zap.cooking NIP-05 identity</span>
            </li>
          </ul>
        </div>

        <!-- Section Divider -->
        <div class="section-divider"></div>

        <!-- Community & Content -->
        <div class="benefit-section">
          <h4 class="section-header">Community & Content</h4>
          <ul class="benefit-list">
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Access to pantry.zap.cooking private relay</span>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Featured recipe collections</span>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Exclusive Cook+ member badge</span>
            </li>
          </ul>
        </div>

        <!-- Section Divider -->
        <div class="section-divider"></div>

        <!-- Member Perks -->
        <div class="benefit-section">
          <h4 class="section-header">Member Perks</h4>
          <ul class="benefit-list">
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Early access to new features</span>
            </li>
            <li>
              <span class="checkmark">✓</span>
              <span class="feature-text">Vote on features and roadmap</span>
            </li>
          </ul>
        </div>
      </div>

      <!-- Payment Method Selection -->
      <div class="payment-method-selection">
        <h3>Choose Payment Method</h3>
        <div class="payment-methods">
          <label class="payment-method-option {paymentMethod === 'stripe' ? 'selected' : ''}">
            <input 
              type="radio" 
              name="paymentMethod" 
              value="stripe" 
              bind:group={paymentMethod}
              disabled={loading}
            />
            <div class="payment-method-content">
              <div class="payment-method-header">
                <span class="payment-icon">💳</span>
                <span class="payment-name">Credit Card</span>
              </div>
              <span class="payment-provider">via Stripe</span>
            </div>
          </label>

          <label class="payment-method-option {paymentMethod === 'lightning' ? 'selected' : ''}">
            <input 
              type="radio" 
              name="paymentMethod" 
              value="lightning" 
              bind:group={paymentMethod}
              disabled={loading}
            />
            <div class="payment-method-content">
              <div class="payment-method-header">
                <span class="payment-icon">⚡</span>
                <span class="payment-name">Bitcoin Lightning</span>
              </div>
              <div class="payment-provider bitcoin-pricing">
                {#if bitcoinPriceLoading}
                  <span class="loading-price">Loading price...</span>
                {:else if amountSats}
                  <span class="sats-amount">{amountSats.toLocaleString()} sats</span>
                  <span class="usd-pricing">
                    <span class="original-price">${COOK_PLUS_PRICE_USD}</span>
                    <span class="discounted-price">${discountedUsdAmount?.toFixed(2)}</span>
                    <span class="discount-badge">{discountPercent}% OFF</span>
                  </span>
                {:else}
                  <span class="usd-pricing">
                    <span class="original-price">${COOK_PLUS_PRICE_USD}</span>
                    <span class="discounted-price">${discountedUsdAmount?.toFixed(2)}</span>
                    <span class="discount-badge">{discountPercent}% OFF</span>
                  </span>
                {/if}
              </div>
            </div>
          </label>
        </div>
      </div>

      {#if paymentMethod === 'lightning'}
        <div class="promo-section">
          {#if appliedPromo}
            <div class="promo-applied">
              <span class="promo-applied-text">✓ {appliedPromo.code} — {appliedPromo.label}</span>
              <button type="button" class="promo-clear" on:click={clearPromo} disabled={loading}>
                Remove
              </button>
            </div>
          {:else}
            <div class="promo-input-row">
              <input
                type="text"
                class="promo-input"
                placeholder="Have a promo code?"
                bind:value={promoCode}
                disabled={promoApplying || loading}
                on:keydown={(e) => e.key === 'Enter' && applyPromoCode()}
              />
              <button
                type="button"
                class="promo-apply"
                on:click={applyPromoCode}
                disabled={promoApplying || loading || !promoCode.trim()}
              >
                {promoApplying ? '…' : 'Apply'}
              </button>
            </div>
          {/if}
          {#if promoError}
            <p class="promo-error">{promoError}</p>
          {/if}
        </div>
      {/if}

      <div class="billing-disclosure">
        {#if paymentMethod === 'stripe'}
          <p>Paying by card — this is a subscription. It renews automatically each {billingTermNoun} until you cancel.</p>
          <p>Cancel anytime from your membership page. You keep access through the end of your current billing period.</p>
          <p>Except where required by law, we do not provide prorated refunds for partial billing periods.</p>
        {:else}
          <p>Paying by Lightning — one payment covers one {billingTermNoun}. It does not renew on its own; you'll need to renew when the {billingTermNoun} is up.</p>
          <p>Except where required by law, we do not provide prorated refunds for partial billing periods.</p>
        {/if}
      </div>

      <button
        class="checkout-button"
        on:click={proceedToCheckout}
        disabled={loading || !isLoggedIn}
      >
        {#if loading}
          {#if paymentMethod === 'lightning' && lightningInvoice}
            Waiting for payment...
          {:else}
            Processing...
          {/if}
        {:else if !isLoggedIn}
          Please log in first
        {:else if paymentMethod === 'stripe'}
          Proceed to Checkout
        {:else}
          Pay with Lightning
        {/if}
      </button>

      <p class="checkout-note">
        {#if paymentMethod === 'stripe'}
          🔒 Secure payment via Stripe
        {:else}
          ⚡ Instant payment via Bitcoin Lightning Network
        {/if}
      </p>
    </div>
  </div>
</div>

<style>
  .checkout-page {
    min-height: 80vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2rem;
  }

  .checkout-container {
    max-width: 600px;
    width: 100%;
  }

  .checkout-container h1 {
    text-align: center;
    font-size: 2.5rem;
    font-weight: 900;
    margin-bottom: 2rem;
    background: linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary) 50%, var(--color-primary) 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
  }

  .error-message {
    background: rgba(220, 38, 38, 0.1);
    border: 1px solid rgba(220, 38, 38, 0.3);
    color: var(--color-danger);
    padding: 1rem;
    border-radius: 8px;
    margin-bottom: 1.5rem;
    text-align: center;
  }

  .checkout-card {
    background: color-mix(in srgb, var(--color-bg-secondary) 60%, transparent);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 2px solid;
    border-image: linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary) 50%, var(--color-primary) 100%) 1;
    border-radius: 16px;
    padding: 2.5rem;
    /* Contain the card within the viewport: count padding+border in the width
       and never let a flex child push it past the screen edge. */
    box-sizing: border-box;
    width: 100%;
    max-width: 100%;
    box-shadow:
      0 8px 32px color-mix(in srgb, var(--color-primary) 15%, transparent),
      0 0 0 1px color-mix(in srgb, var(--color-primary) 10%, transparent);
  }

  .checkout-header {
    text-align: center;
    margin-bottom: 2rem;
    padding-bottom: 2rem;
    border-bottom: 1px solid rgba(236, 71, 0, 0.2);
  }

  .checkout-header h2 {
    font-size: 1.75rem;
    font-weight: 700;
    color: var(--color-text-primary);
    margin: 0 0 1rem 0;
  }

  .checkout-price {
    display: flex;
    align-items: baseline;
    justify-content: center;
    gap: 0.5rem;
  }

  .checkout-price .price {
    font-size: 3rem;
    font-weight: 900;
    color: var(--color-primary);
  }

  .checkout-price .period {
    font-size: 1.2rem;
    color: var(--color-caption);
  }

  .billing-disclosure {
    /* Sits directly above the pay button, after the payment-method selector,
       so the terms on screen always match the method the buyer has chosen. */
    margin: 0 0 1.25rem;
    padding: 0.85rem 1rem;
    border-radius: 8px;
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
  }

  .billing-disclosure p {
    margin: 0 0 0.4rem;
    font-size: 0.85rem;
    line-height: 1.45;
    color: var(--color-text-secondary);
  }

  .billing-disclosure p:last-child {
    margin-bottom: 0;
  }

  .checkout-benefits {
    margin-bottom: 2rem;
  }

  .checkout-benefits h3 {
    font-size: 1.2rem;
    font-weight: 600;
    color: var(--color-text-primary);
    margin: 0 0 1.5rem 0;
  }

  .benefit-section {
    margin-bottom: 1.5rem;
  }

  .benefit-section:last-of-type {
    margin-bottom: 0;
  }

  .section-header {
    font-size: 1rem;
    font-weight: 700;
    color: var(--color-text-primary);
    margin: 0 0 0.75rem 0;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    font-size: 0.875rem;
  }

  .section-divider {
    height: 1px;
    background: color-mix(in srgb, var(--color-primary) 15%, transparent);
    margin: 1.5rem 0;
  }

  .benefit-list {
    list-style: none;
    padding: 0;
    margin: 0;
  }

  .benefit-list li {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.75rem 0;
    color: var(--color-text-secondary);
    font-size: 1rem;
  }

  .checkmark {
    color: var(--color-success);
    font-weight: bold;
    flex-shrink: 0;
    margin-top: 0.125rem;
  }

  .feature-icon {
    font-size: 1.25rem;
    flex-shrink: 0;
    margin-top: 0.125rem;
  }

  .feature-content {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex: 1;
  }

  .feature-text {
    color: var(--color-text-secondary);
    line-height: 1.5;
  }

  .feature-subtext {
    color: var(--color-caption);
    font-size: 0.875rem;
    font-style: italic;
  }

  /* Payment Method Selection */
  .payment-method-selection {
    margin-bottom: 2rem;
    padding: 1.5rem;
    background: color-mix(in srgb, var(--color-primary) 5%, transparent);
    border-radius: 12px;
    border: 1px solid color-mix(in srgb, var(--color-primary) 20%, transparent);
  }

  .payment-method-selection h3 {
    font-size: 1.1rem;
    font-weight: 600;
    color: var(--color-text-primary);
    margin: 0 0 1rem 0;
  }

  .payment-methods {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .payment-method-option {
    display: flex;
    align-items: center;
    padding: 1rem;
    background: color-mix(in srgb, var(--color-bg-secondary) 60%, transparent);
    border: 2px solid color-mix(in srgb, var(--color-primary) 20%, transparent);
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .payment-method-option:hover:not(:has(input:disabled)) {
    border-color: color-mix(in srgb, var(--color-primary) 40%, transparent);
    background: color-mix(in srgb, var(--color-bg-secondary) 80%, transparent);
  }

  .payment-method-option.selected {
    border-color: var(--color-primary);
    background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  }

  .payment-method-option input[type="radio"] {
    margin-right: 1rem;
    width: 20px;
    height: 20px;
    cursor: pointer;
  }

  .payment-method-content {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .payment-method-header {
    display: flex;
    align-items: center;
    gap: 0.5rem 0.75rem;
    flex-wrap: wrap;
  }

  .payment-icon {
    font-size: 1.5rem;
  }

  .payment-name {
    font-size: 1rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }

  .payment-provider {
    font-size: 0.85rem;
    color: var(--color-caption);
    margin-left: 2.25rem;
  }

  .bitcoin-pricing {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .sats-amount {
    font-weight: 600;
    color: var(--color-warning);
    font-size: 0.95rem;
  }

  .usd-pricing {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .original-price {
    text-decoration: line-through;
    color: var(--color-caption);
    font-size: 0.85rem;
  }

  .discounted-price {
    color: var(--color-success);
    font-weight: 600;
    font-size: 0.9rem;
  }

  .discount-badge {
    background: linear-gradient(135deg, #10b981, #059669);
    color: var(--color-on-action);
    padding: 0.15rem 0.5rem;
    border-radius: 10px;
    font-size: 0.65rem;
    font-weight: 700;
    flex-shrink: 0;
    /* Sits inline with the price (see .usd-pricing), not floated to its own
       line — so the badge's % always reads next to the price it describes. */
  }

  .loading-price {
    color: var(--color-caption);
    font-style: italic;
  }

  .payment-method-option:has(input:disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .checkout-button {
    width: 100%;
    padding: 1.25rem 2rem;
    background: linear-gradient(135deg, var(--color-action) 0%, var(--color-action) 100%);
    color: var(--color-on-action);
    border: none;
    border-radius: 12px;
    font-size: 1.25rem;
    font-weight: 700;
    cursor: pointer;
    transition: all 0.3s ease;
    box-shadow: 0 4px 12px color-mix(in srgb, var(--color-primary) 30%, transparent);
    margin-bottom: 1rem;
  }

  .checkout-button:hover:not(:disabled) {
    transform: translateY(-2px);
    box-shadow: 0 6px 20px color-mix(in srgb, var(--color-primary) 40%, transparent);
    background: linear-gradient(135deg, var(--color-action-hover) 0%, var(--color-action-hover) 100%);
  }

  .checkout-button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .checkout-note {
    text-align: center;
    color: var(--color-caption);
    font-size: 0.9rem;
    margin: 0;
  }

  html.dark .checkout-card {
    background: color-mix(in srgb, var(--color-bg-secondary) 70%, transparent);
  }

  html.dark .payment-method-selection {
    background: color-mix(in srgb, var(--color-primary) 8%, transparent);
    border-color: color-mix(in srgb, var(--color-primary) 20%, transparent);
  }

  html.dark .payment-method-option {
    background: color-mix(in srgb, var(--color-bg-secondary) 70%, transparent);
  }

  html.dark .payment-method-option.selected {
    background: color-mix(in srgb, var(--color-primary) 15%, transparent);
  }

  @media (max-width: 480px) {
    /* Tighten the outer chrome so the card fits narrow screens without
       horizontal overflow. */
    .checkout-page {
      padding: 1rem;
    }

    .checkout-card {
      padding: 1.5rem;
    }

    .payment-method-option {
      padding: 0.75rem;
    }

    .payment-method-option input[type="radio"] {
      margin-right: 0.6rem;
    }

    .payment-icon {
      font-size: 1.25rem;
    }

    .payment-name {
      font-size: 0.9rem;
    }

    /* Drop the indent that pushed "57,470 sats" onto a second line. */
    .payment-provider {
      margin-left: 0;
    }
  }

  /* Promo code */
  .promo-section {
    margin-bottom: 1.5rem;
  }
  .promo-input-row {
    display: flex;
    gap: 0.5rem;
  }
  .promo-input {
    flex: 1;
    /* Allow the flex input to shrink below its intrinsic/placeholder width so
       the row (input + Apply) never forces the card wider than the screen. */
    min-width: 0;
    box-sizing: border-box;
    padding: 0.75rem 1rem;
    background: color-mix(in srgb, var(--color-bg-secondary) 60%, transparent);
    border: 2px solid color-mix(in srgb, var(--color-primary) 20%, transparent);
    border-radius: 8px;
    color: var(--color-text-primary);
    font-size: 0.95rem;
  }
  .promo-input:focus {
    outline: none;
    border-color: var(--color-primary);
  }
  .promo-apply {
    padding: 0.75rem 1.25rem;
    background: color-mix(in srgb, var(--color-primary) 15%, transparent);
    border: 2px solid color-mix(in srgb, var(--color-primary) 40%, transparent);
    border-radius: 8px;
    color: var(--color-primary);
    font-weight: 600;
    cursor: pointer;
    /* Keep its size and stay on screen instead of being clipped off the right. */
    flex-shrink: 0;
  }
  .promo-apply:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .promo-applied {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.3);
    border-radius: 8px;
  }
  .promo-applied-text {
    color: var(--color-success);
    font-weight: 600;
    font-size: 0.9rem;
  }
  .promo-clear {
    background: none;
    border: none;
    color: var(--color-caption);
    cursor: pointer;
    font-size: 0.85rem;
    text-decoration: underline;
  }
  .promo-error {
    margin: 0.5rem 0 0;
    color: var(--color-danger);
    font-size: 0.85rem;
  }
</style>

