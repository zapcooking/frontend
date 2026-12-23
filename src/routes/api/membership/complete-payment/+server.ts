/**
 * Complete Membership Payment (Stripe)
 *
 * Verifies Stripe payment and registers it with Pantry, which counts it once.
 *
 * POST /api/membership/complete-payment
 *
 * Body:
 * {
 *   sessionId: string,
 *   pubkey: string
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import {
  cookPaymentFromSession,
  registerCookPayment,
  sessionWasRefunded,
  type Registration
} from '$lib/membershipPayments.server';
import { endedAnswer, heldAnswer, registrationFailedAnswer } from '$lib/paymentAnswers.server';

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

    // Get secrets
    const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;
    if (!API_SECRET) {
      console.error('[Membership Payment] RELAY_API_SECRET not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    const stripeKey = platform?.env?.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      console.error('[Membership Payment] STRIPE_SECRET_KEY not configured');
      return json({ error: 'Payment service unavailable' }, { status: 500 });
    }

    // Verify Stripe session
    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2025-12-15.clover',
      typescript: true,
    });

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status !== 'paid') {
      return json({ error: 'Payment not completed' }, { status: 400 });
    }

    // Verify pubkey matches session metadata (prevents claiming another user's payment)
    if (session.metadata?.pubkey && session.metadata.pubkey.toLowerCase() !== pubkey.toLowerCase()) {
      return json({ error: 'Pubkey does not match payment session' }, { status: 403 });
    }

    const read = cookPaymentFromSession(session);
    if ('error' in read) return json({ error: read.error }, { status: 400 });
    const { payment } = read;

    let result: Registration;
    try {
      // Stripe still calls a refunded session "paid".
      if (await sessionWasRefunded(stripe, session)) {
        return json({ error: 'Payment was refunded' }, { status: 400 });
      }
      result = await registerCookPayment({ ...payment, pubkey }, API_SECRET, stripe);
    } catch (error) {
      return registrationFailedAnswer(error);
    }
    if (result.status === 'held') return heldAnswer();
    if (result.status === 'ended' || result.status === 'handled') return endedAnswer();

    return json({
      success: true,
      tier: payment.tier,
      subscriptionEnd: result.subscriptionEnd,
      message: `${payment.tier === 'cook' ? 'Cook+' : 'Pro Kitchen'} membership activated`,
      nip05: result.name && `${result.name}@zap.cooking`,
      nip05Username: result.name,
      canChooseName: result.canChooseName
    });

  } catch (error: any) {
    console.error('[Membership Payment] Error completing payment:', error.message);

    return json(
      { error: 'Failed to complete payment', success: false },
      { status: 500 }
    );
  }
};
