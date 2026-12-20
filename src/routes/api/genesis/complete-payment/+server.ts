/**
 * Complete Genesis Founder Payment
 *
 * Verifies Stripe payment and adds member to relay API.
 *
 * POST /api/genesis/complete-payment
 *
 * Body:
 * {
 *   sessionId: string,
 *   pubkey: string
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { GENESIS_CHECKOUT_TIER, registerFounder, type FounderRegistration } from '$lib/founderRegistration.server';
import { endedAnswer, heldAnswer, registrationFailedAnswer } from '$lib/paymentAnswers.server';
// autoClaimNip05 not used — NIP-05 claiming is handled by the confirmation page

export const POST: RequestHandler = async ({ request, platform }) => {
  // Membership feature flag guard
  const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true') {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { sessionId, pubkey } = body;

    if (!sessionId || !pubkey) {
      return json(
        { error: 'sessionId and pubkey are required' },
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

    // Get API secret
    const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (!API_SECRET) {
      console.error('[Genesis Payment] RELAY_API_SECRET not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    // Verify Stripe session
    const stripeKey = platform?.env?.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      console.error('[Genesis Payment] STRIPE_SECRET_KEY not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2025-12-15.clover',
      typescript: true,
    });

    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent.latest_charge']
    });

    if (session.payment_status !== 'paid') {
      return json({ error: 'Payment not completed' }, { status: 400 });
    }

    // Any other tier is refused: a Cook+ payment must not buy a Founders seat.
    if (session.metadata?.tier !== GENESIS_CHECKOUT_TIER) {
      return json(
        { error: 'Payment session is not for the Genesis Founder tier' },
        { status: 400 }
      );
    }

    // One payment, one account. A session that names nobody could otherwise be
    // used again for another seat.
    if (session.metadata.pubkey?.toLowerCase() !== pubkey.toLowerCase()) {
      return json({ error: 'Pubkey does not match payment session' }, { status: 403 });
    }

    // Stripe still calls a refunded session "paid".
    const intent = session.payment_intent;
    const charge = typeof intent === 'object' ? intent?.latest_charge : null;
    if (charge && typeof charge === 'object' && charge.refunded) {
      return json({ error: 'Payment was refunded' }, { status: 400 });
    }

    let registration: FounderRegistration;
    try {
      registration = await registerFounder({
        pubkey,
        payment: { id: session.id, paidAt: new Date(session.created * 1000), method: 'stripe' },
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
      success: true,
      founderNumber: registration.founderNumber,
      message:
        registration.outcome === 'already-founder'
          ? 'Genesis Founder membership already active'
          : 'Genesis Founder membership activated',
      nip05: registration.name && `${registration.name}@zap.cooking`,
      nip05Username: registration.name,
      canChooseName: registration.canChooseName
    });

  } catch (error: any) {
    console.error('[Genesis Payment] Error:', error.message);

    return json(
      { error: 'Failed to complete payment' },
      { status: 500 }
    );
  }
};
