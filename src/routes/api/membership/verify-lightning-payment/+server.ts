/**
 * Verify Lightning Payment for Membership
 *
 * Verifies that a Lightning payment was completed via Strike API
 * and registers it with Pantry, which counts it once.
 *
 * POST /api/membership/verify-lightning-payment
 *
 * Body:
 * {
 *   receiveRequestId: string,  // Strike receive request ID
 *   paymentHash: string,       // Payment hash (fallback lookup)
 *   pubkey: string,
 *   tier: 'cook' | 'pro',
 *   period: 'annual' | 'monthly',
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getReceiveRequestReceives } from '$lib/strikeService.server';
import {
  cookPaymentFromInvoice,
  registerCookPayment,
  type Registration
} from '$lib/membershipPayments.server';
import { endedAnswer, heldAnswer, registrationFailedAnswer } from '$lib/paymentAnswers.server';
import { getInvoiceMetadata, getInvoiceMetadataByPaymentHash } from '$lib/invoiceMetadataStore.server';

export const POST: RequestHandler = async ({ request, platform }) => {
  // Membership feature flag guard
  const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true') {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { receiveRequestId, paymentHash, pubkey, tier, period } = body;

    if (!pubkey || !tier || !period) {
      return json(
        { error: 'pubkey, tier, and period are required' },
        { status: 400 }
      );
    }

    if (!receiveRequestId && !paymentHash) {
      return json(
        { error: 'receiveRequestId or paymentHash is required' },
        { status: 400 }
      );
    }

    if (!['cook', 'pro'].includes(tier)) {
      return json(
        { error: 'Invalid tier. Must be "cook" or "pro"' },
        { status: 400 }
      );
    }

    if (!['annual', 'monthly'].includes(period)) {
      return json(
        { error: 'Invalid period. Must be "annual" or "monthly"' },
        { status: 400 }
      );
    }

    // Validate pubkey format
    if (!/^[0-9a-fA-F]{64}$/.test(pubkey)) {
      return json(
        { error: 'Invalid pubkey format' },
        { status: 400 }
      );
    }

    // Look up stored metadata to verify the request matches what was created
    const kv = platform?.env?.GATED_CONTENT ?? null;
    if (!kv && env.NODE_ENV === 'production') {
      console.error('[Verify Lightning] GATED_CONTENT KV binding is missing in production environment');
      return json(
        {
          error: 'Service unavailable',
          message: 'GATED_CONTENT KV namespace is not configured'
        },
        { status: 503 }
      );
    }
    const metadata = receiveRequestId
      ? await getInvoiceMetadata(kv, receiveRequestId)
      : await getInvoiceMetadataByPaymentHash(kv, paymentHash);

    if (!metadata) {
      return json(
        { error: 'Invoice not found or expired. Please create a new invoice.' },
        { status: 404 }
      );
    }

    // Verify pubkey matches the one that created the invoice
    if (metadata.pubkey.toLowerCase() !== pubkey.toLowerCase()) {
      return json(
        { error: 'Pubkey does not match the invoice creator' },
        { status: 403 }
      );
    }

    // Genesis Founder invoices share this store; they are redeemed by
    // /api/genesis/verify-lightning-payment, not here. (A missing product
    // is a legacy membership entry from before the field existed.)
    if (metadata.product === 'genesis') {
      return json(
        { error: 'This invoice is for the Genesis Founder tier' },
        { status: 403 }
      );
    }

    // Verify payment completion via Strike API
    const lookupId = metadata.receiveRequestId;
    const receives = await getReceiveRequestReceives(lookupId, platform);
    const completedReceive = receives.find(r => r.state === 'COMPLETED');

    if (!completedReceive) {
      return json(
        { error: 'Payment not yet completed', paid: false },
        { status: 402 }
      );
    }

    console.log('[Verify Lightning] Payment confirmed via Strike API:', {
      receiveRequestId: lookupId,
      pubkey: pubkey.substring(0, 16) + '...',
      tier,
      period,
    });

    // Get API secret for relay API
    const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (!API_SECRET) {
      return registrationFailedAnswer(new Error('RELAY_API_SECRET not configured'));
    }

    // The invoice says what was bought, not the request.
    const payment = cookPaymentFromInvoice(metadata);
    let result: Registration;
    try {
      result = await registerCookPayment(payment, API_SECRET);
    } catch (error) {
      return registrationFailedAnswer(error);
    }
    if (result.status === 'handled') return endedAnswer();
    // Invoices are kept for days and terms last a month or more, so one that
    // has "ended" was cancelled by hand: a question for support as well.
    if (result.status !== 'active') return heldAnswer();

    return json({
      success: true,
      subscriptionEnd: result.subscriptionEnd,
      message: `${payment.tier === 'cook' ? 'Cook+' : 'Pro Kitchen'} membership activated via Lightning`,
      nip05: result.name && `${result.name}@zap.cooking`,
      nip05Username: result.name,
      canChooseName: result.canChooseName
    });

  } catch (error: any) {
    console.error('[Verify Lightning] Error:', error);

    return json(
      {
        error: error.message || 'Failed to verify payment',
        success: false
      },
      { status: 500 }
    );
  }
};
