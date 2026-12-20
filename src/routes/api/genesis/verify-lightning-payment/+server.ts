/**
 * Verify Lightning Payment for Genesis Founder
 *
 * Verifies that a Lightning payment was completed via Strike API
 * and registers the Genesis Founder membership.
 *
 * POST /api/genesis/verify-lightning-payment
 *
 * Body:
 * {
 *   receiveRequestId: string,  // Strike receive request ID
 *   paymentHash: string,       // Payment hash (fallback lookup)
 *   pubkey: string,
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { registerFounder, type FounderRegistration } from '$lib/founderRegistration.server';
import { endedAnswer, heldAnswer, registrationFailedAnswer } from '$lib/paymentAnswers.server';
import { getReceiveRequestReceives } from '$lib/strikeService.server';
// autoClaimNip05 not used — NIP-05 claiming is handled by the confirmation page
import { getInvoiceMetadata, getInvoiceMetadataByPaymentHash } from '$lib/invoiceMetadataStore.server';

export const POST: RequestHandler = async ({ request, platform }) => {
  // Membership feature flag guard
  const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true') {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { receiveRequestId, paymentHash, pubkey } = body;

    if (!pubkey) {
      return json({ error: 'pubkey is required' }, { status: 400 });
    }

    if (!receiveRequestId && !paymentHash) {
      return json(
        { error: 'receiveRequestId or paymentHash is required' },
        { status: 400 }
      );
    }

    // Validate pubkey format
    if (!/^[0-9a-fA-F]{64}$/.test(pubkey)) {
      return json({ error: 'Invalid pubkey format' }, { status: 400 });
    }

    // Look up stored metadata to verify the request
    const kv = platform?.env?.GATED_CONTENT ?? null;
    if (!kv && env.NODE_ENV === 'production') {
      console.error('[Genesis Lightning] GATED_CONTENT KV binding is missing in production environment');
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

    // Only an invoice minted by /api/genesis/create-lightning-invoice can
    // redeem a founder slot. The metadata store is shared with membership
    // invoices, which have the same pubkey/tier/period shape at a fraction
    // of the price — without this check a paid monthly membership invoice
    // was enough to claim a lifetime Genesis Founder membership.
    if (metadata.product !== 'genesis') {
      console.warn('[Genesis Lightning] Rejected non-genesis invoice:', {
        receiveRequestId: metadata.receiveRequestId,
        product: metadata.product ?? 'legacy',
      });
      return json(
        { error: 'Invoice was not created for the Genesis Founder tier' },
        { status: 403 }
      );
    }

    // Verify payment completion via Strike API
    const lookupId = metadata.receiveRequestId;
    const receives = await getReceiveRequestReceives(lookupId, platform);
    const completedReceive = receives.find(r => r.state === 'COMPLETED');

    if (!completedReceive) {
      return json(
        { error: 'Payment not yet completed', verified: false },
        { status: 402 }
      );
    }

    console.log('[Genesis Lightning] Payment confirmed via Strike API:', {
      receiveRequestId: lookupId,
      pubkey: pubkey.substring(0, 16) + '...',
    });

    // Get API secret for members API
    const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (!API_SECRET) {
      return registrationFailedAnswer(new Error('RELAY_API_SECRET not configured'));
    }

    let registration: FounderRegistration;
    try {
      registration = await registerFounder({
        pubkey,
        payment: { id: lookupId, paidAt: new Date(metadata.createdAt), method: 'lightning_strike' },
        apiSecret: API_SECRET
      });
    } catch (error) {
      return registrationFailedAnswer(error);
    }
    if (registration.outcome === 'held') return heldAnswer();
    if (registration.outcome === 'handled') return endedAnswer();

    // Don't auto-claim NIP-05 here — let the confirmation page
    // show the username chooser so the user can pick their own name or skip
    return json({
      verified: true,
      founderNumber: registration.founderNumber,
      message:
        registration.outcome === 'already-founder'
          ? 'Genesis Founder membership already active'
          : 'Genesis Founder membership activated via Lightning',
      nip05: registration.name && `${registration.name}@zap.cooking`,
      nip05Username: registration.name,
      canChooseName: registration.canChooseName
    });

  } catch (error: any) {
    console.error('[Genesis Lightning] Error:', error);

    return json(
      {
        error: error.message || 'Failed to verify payment',
        verified: false
      },
      { status: 500 }
    );
  }
};
