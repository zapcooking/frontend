/**
 * Stripe Checkout Session API Endpoint
 * 
 * Creates a Stripe checkout session for membership payments.
 * 
 * POST /api/stripe/create-session
 * 
 * Body:
 * {
 *   tier: 'cook' | 'pro',
 *   period: 'annual' | 'monthly',
 *   successUrl: string,
 *   cancelUrl: string,
 *   pubkey: string,
 *   customerEmail?: string
 * }
 *
 * Requires a NIP-98 `Authorization` header signed by `pubkey`: the answer says
 * whether that member's card renews. An account that shouldn't pay again gets a
 * 409 with a `notice` (see $lib/membership/checkoutNotice) and no checkout.
 * 
 * Returns:
 * {
 *   sessionId: string,
 *   url: string
 * }
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { createCheckoutSession } from '$lib/stripeService.server';
import { membershipCheckoutNotice } from '$lib/checkoutGuard.server';
import { normalizeMemberPubkey } from '$lib/membershipApi.server';
import { verifyNip98 } from '$lib/nip98.server';
import { env } from '$env/dynamic/private';
import { PRO_KITCHEN_CLOSED, SIGN_AGAIN, TRY_AGAIN } from '$lib/membership/checkoutNotice';

export const POST: RequestHandler = async ({ request, platform }) => {
  // Membership feature flag guard - return 403 when disabled
  const MEMBERSHIP_ENABLED = platform?.env?.MEMBERSHIP_ENABLED || env.MEMBERSHIP_ENABLED;
  if (MEMBERSHIP_ENABLED?.toLowerCase() !== 'true') {
    return json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    // Read once: the signature covers these exact bytes.
    const bodyBytes = new Uint8Array(await request.arrayBuffer());
    const body = JSON.parse(new TextDecoder().decode(bodyBytes));

    // Validate required fields
    const { tier, period, successUrl, cancelUrl, customerEmail } = body;
    
    // Pro Kitchen is no longer for sale. Payments already made still count.
    if (tier === 'pro') return json({ error: PRO_KITCHEN_CLOSED }, { status: 410 });
    if (tier !== 'cook') {
      return json(
        { error: 'Invalid tier. Must be "cook"' },
        { status: 400 }
      );
    }
    
    if (!period || !['annual', 'monthly'].includes(period)) {
      return json(
        { error: 'Invalid period. Must be "annual" or "monthly"' },
        { status: 400 }
      );
    }
    
    if (!successUrl || !cancelUrl) {
      return json(
        { error: 'successUrl and cancelUrl are required' },
        { status: 400 }
      );
    }

    // Validate redirect URLs belong to the same origin as the request
    const requestUrl = new URL(request.url);
    const allowedOrigin =
      request.headers.get('origin') ?? `${requestUrl.protocol}//${requestUrl.host}`;

    try {
      // Support both absolute and relative redirect URLs by resolving against the allowed origin
      const successTarget = new URL(successUrl, allowedOrigin);
      const cancelTarget = new URL(cancelUrl, allowedOrigin);

      if (successTarget.origin !== allowedOrigin || cancelTarget.origin !== allowedOrigin) {
        return json(
          { error: 'Redirect URLs must match the request origin' },
          { status: 400 }
        );
      }
    } catch {
      return json(
        { error: 'Invalid redirect URL format' },
        { status: 400 }
      );
    }

    // A subscription without an account can't be matched to a member later.
    const pubkey = normalizeMemberPubkey(body.pubkey);
    if (!pubkey) return json({ error: 'A valid pubkey is required' }, { status: 400 });
    const signed = await verifyNip98(request, { expectedPubkey: pubkey, bodyBytes });
    if (!signed.ok) {
      console.warn('[Stripe API] NIP-98 rejected:', signed.reason);
      return json({ error: SIGN_AGAIN }, { status: 403 });
    }

    const check = await membershipCheckoutNotice(pubkey, platform, { cards: true });
    if (check.state === 'unknown') return json({ error: TRY_AGAIN }, { status: 503 });
    if (check.state === 'stop') {
      return json({ error: 'No checkout needed', notice: check.notice }, { status: 409 });
    }

    // Create Stripe checkout session
    const session = await createCheckoutSession({
      tier,
      period,
      successUrl,
      cancelUrl,
      customerEmail,
      pubkey,
    });
    
    return json({
      sessionId: session.sessionId,
      url: session.url,
    });
    
  } catch (error: any) {
    console.error('[Stripe API] Error creating checkout session:', error);
    
    return json(
      { error: 'Failed to create checkout session' },
      { status: 500 }
    );
  }
};

