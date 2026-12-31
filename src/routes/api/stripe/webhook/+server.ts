/**
 * Stripe Webhook Handler
 *
 * Receives webhook events from Stripe for reliable server-side payment processing.
 * Handles checkout completion, subscription updates, and cancellations.
 *
 * POST /api/stripe/webhook
 *
 * Events handled:
 *  - checkout.session.completed  — registers member after successful payment
 *  - invoice.paid                — extends membership on a recurring renewal
 *  - customer.subscription.updated — logs subscription changes
 *  - customer.subscription.deleted — logs cancellation
 *
 * `invoice.payment_succeeded` is intentionally NOT handled: Stripe fires it for
 * the same invoice as `invoice.paid`, so handling both would race two renewals
 * for one payment. `invoice.paid` must be enabled on the endpoint in the Stripe
 * Dashboard or renewals will silently do nothing.
 *
 * Configure in Stripe Dashboard > Webhooks with signing secret in STRIPE_WEBHOOK_SECRET.
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type Stripe from 'stripe';
import {
  PaymentBelongsToAnother,
  cookPaymentFromSession,
  registerCookPayment,
  sessionWasRefunded,
  type CookPayment
} from '$lib/membershipPayments.server';
import { GENESIS_CHECKOUT_TIER } from '$lib/founderRegistration.server';
import { planRenewalFromInvoice } from '$lib/stripeRenewal';
import { invoiceWasRefunded } from '$lib/stripeSubscriptions.server';

export const POST: RequestHandler = async ({ request, platform }) => {
  // Membership feature flag guard
  const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true') {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    // Get Stripe secret key
    const stripeKey = platform?.env?.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      console.error('[Stripe Webhook] STRIPE_SECRET_KEY not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    // Get webhook signing secret
    const webhookSecret = platform?.env?.STRIPE_WEBHOOK_SECRET || env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('[Stripe Webhook] STRIPE_WEBHOOK_SECRET not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    // Read raw body for signature verification
    const rawBody = await request.text();
    const signature = request.headers.get('stripe-signature');

    if (!signature) {
      console.error('[Stripe Webhook] Missing stripe-signature header');
      return json({ error: 'Missing stripe-signature header' }, { status: 400 });
    }

    // Dynamic import to avoid Cloudflare Workers build issues
    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2025-12-15.clover',
      typescript: true,
    });

    // Verify webhook signature
    let event: any;
    try {
      event = await stripe.webhooks.constructEventAsync(rawBody, signature, webhookSecret);
    } catch (err: any) {
      console.error('[Stripe Webhook] Signature verification failed:', err.message);
      return json({ error: 'Invalid signature' }, { status: 401 });
    }

    console.log('[Stripe Webhook] Received event:', {
      type: event.type,
      id: event.id,
    });

    // Handle events
    switch (event.type) {
      case 'checkout.session.completed': {
        await handleCheckoutCompleted(event.data.object, platform, stripe);
        break;
      }

      case 'invoice.paid': {
        await handleInvoicePaid(event.data.object, platform, stripe);
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        console.log('[Stripe Webhook] Subscription updated:', {
          subscriptionId: subscription.id,
          status: subscription.status,
          currentPeriodEnd: subscription.current_period_end,
        });
        // Renewal extension is driven by invoice.paid, not by this event —
        // subscription.updated fires for plan/price/status changes too, and
        // carries no signal that money actually moved.
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        console.log('[Stripe Webhook] Subscription deleted:', {
          subscriptionId: subscription.id,
          status: subscription.status,
        });
        // Membership expires naturally via subscription_end date
        break;
      }

      default: {
        console.log('[Stripe Webhook] Unhandled event type:', event.type);
      }
    }

    return json({ received: true });
  } catch (error: any) {
    console.error('[Stripe Webhook] Error processing webhook:', error);
    return json({ error: 'Webhook processing failed' }, { status: 500 });
  }
};

/**
 * Handle checkout.session.completed event.
 *
 * Extracts pubkey/tier/period from session metadata and registers the member.
 * Skips genesis sessions (complex founder-number logic handled client-side).
 *
 * A failure that could pass is thrown, so Stripe sends the event again. The
 * confirmation page registers the same payment, and it still counts once.
 */
async function handleCheckoutCompleted(session: any, platform: any, stripe: Stripe) {
  const metadata = session.metadata || {};
  const { pubkey, tier, period } = metadata;

  console.log('[Stripe Webhook] Checkout completed:', {
    sessionId: session.id,
    paymentStatus: session.payment_status,
    tier,
    period,
    hasPubkey: !!pubkey,
  });

  // Skip if payment not actually paid
  if (session.payment_status !== 'paid') {
    console.log('[Stripe Webhook] Payment not paid, skipping. Status:', session.payment_status);
    return;
  }

  // Skip genesis sessions — handled by client-side genesis/complete-payment
  if (tier === GENESIS_CHECKOUT_TIER) {
    console.log('[Stripe Webhook] Genesis session — skipping webhook registration (handled client-side)');
    return;
  }

  // ZC-SEC-009: a payment must name the account it's for. This one doesn't, so nothing
  // registers it, here or on the confirmation page. Support matches it by hand.
  if (!pubkey) {
    console.warn('[Stripe Webhook] No pubkey in session metadata — not registered. Support has to match this payment to an account:', session.id);
    return;
  }

  // Validate pubkey format
  if (!/^[0-9a-fA-F]{64}$/.test(pubkey)) {
    console.error('[Stripe Webhook] Invalid pubkey format in metadata:', pubkey);
    return;
  }

  const read = cookPaymentFromSession(session);
  if ('error' in read) {
    console.error(`[Stripe Webhook] ${read.error}:`, { sessionId: session.id, tier, period });
    return;
  }

  const apiSecret = requireApiSecret(platform);
  if (await sessionWasRefunded(stripe, session)) {
    console.log('[Stripe Webhook] Checkout was refunded, skipping:', session.id);
    return;
  }
  await register({ ...read.payment, pubkey }, apiSecret, stripe);
}

/** Thrown, not returned: Stripe's retries can outlast a missing setting. */
function requireApiSecret(platform: any): string {
  const apiSecret = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
  if (!apiSecret) throw new Error('RELAY_API_SECRET not configured');
  return apiSecret;
}

async function register(payment: CookPayment, apiSecret: string, stripe: Stripe) {
  try {
    const result = await registerCookPayment(payment, apiSecret, stripe);
    console.log('[Stripe Webhook] Payment registered:', {
      paymentId: payment.id,
      pubkey: payment.pubkey.substring(0, 16) + '...',
      status: result.status
    });
  } catch (error) {
    if (!(error instanceof PaymentBelongsToAnother)) throw error;
    // Sending it again can't help.
    console.error('[Stripe Webhook] Payment is registered to another account:', payment.id);
  }
}

/**
 * Handle invoice.paid for a recurring subscription cycle.
 *
 * Extends the member's subscription_end by one billing period. This is the only
 * path that keeps a card member active past their first term — Stripe fires
 * checkout.session.completed on the initial checkout only.
 *
 * Pantry failures are thrown so the endpoint returns 500 and Stripe
 * redelivers: a swallowed error is a lost renewal and a member locked out of
 * access they paid for. A missing RELAY_API_SECRET is thrown for the same
 * reason — it is a misconfiguration a redelivery can outlive. Only validation
 * failures are logged-and-returned, because a redelivery carries the same absent
 * metadata and can never do better.
 */
async function handleInvoicePaid(invoice: any, platform: any, stripe: Stripe) {
  const decision = planRenewalFromInvoice(invoice);

  if (decision.action === 'skip') {
    // 'no-pubkey' is the one skip that needs a person. It means a live card
    // subscription was created before subscription_data.metadata existed, so
    // nothing in this codebase can say whose membership to extend — it has to
    // be reconciled by hand against the Stripe customer. Everything else here
    // is an ordinary event we are correct to ignore.
    if (decision.reason === 'no-pubkey') {
      // Both shapes, matching planRenewalFromInvoice — otherwise the one log line
      // that exists for the case needing a human names no subscription at all on
      // a pre-Basil endpoint.
      const subscriptionDetails =
        invoice?.parent?.subscription_details || invoice?.subscription_details;
      console.error('[Stripe Webhook] Renewal invoice has no pubkey in subscription metadata — manual reconciliation required:', {
        invoiceId: invoice?.id,
        customer: invoice?.customer,
        subscription: typeof subscriptionDetails?.subscription === 'string'
          ? subscriptionDetails.subscription
          : subscriptionDetails?.subscription?.id,
      });
      return;
    }

    if (decision.reason === 'not-a-renewal-cycle') {
      console.log('[Stripe Webhook] Invoice paid, not a renewal cycle — skipping:', {
        invoiceId: invoice?.id,
        billingReason: decision.value,
      });
      return;
    }

    // `customer` is logged alongside the invoice id because one of these reasons
    // is a MISSING invoice id, and without the customer that line names nothing
    // anyone could reconcile against.
    console.error(`[Stripe Webhook] Renewal invoice rejected (${decision.reason}):`, {
      invoiceId: invoice?.id,
      customer: invoice?.customer,
      value: decision.value,
    });
    return;
  }

  console.log('[Stripe Webhook] Renewal invoice paid:', {
    invoiceId: invoice.id,
    tier: decision.tier,
    period: decision.period,
    subscriptionMonths: decision.subscriptionMonths,
  });

  const apiSecret = requireApiSecret(platform);
  if (await invoiceWasRefunded(stripe, invoice)) {
    console.log('[Stripe Webhook] Renewal was refunded, skipping:', { invoiceId: invoice.id });
    return;
  }
  await register(
    {
      id: decision.paymentId,
      paidAt: decision.paidAt,
      method: 'stripe',
      pubkey: decision.pubkey,
      tier: decision.tier === 'pro' ? 'pro' : 'cook',
      period: decision.period,
      subscriptionId: decision.subscriptionId,
      renewal: true
    },
    apiSecret,
    stripe
  );
}
