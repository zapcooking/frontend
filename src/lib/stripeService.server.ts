/**
 * Stripe Service
 * 
 * Minimal backend service for Stripe integration.
 * 
 * IMPORTANT: The Stripe secret key is expected to be provided via environment variable:
 * - Environment variable: STRIPE_SECRET_KEY
 * - This should be your TEST/SANDBOX key for development
 * - For production, swap to live keys by updating the environment variable
 * 
 * The key is intentionally NOT hardcoded and must be set in your environment.
 * Example in .env file: STRIPE_SECRET_KEY=sk_test_...
 * 
 * NOTE: This file is server-only and uses SvelteKit's $env system.
 * Using dynamic/private so build doesn't fail when key isn't set.
 */

import { env } from '$env/dynamic/private';

// Initialize Stripe with secret key from environment variable
// This will throw an error at runtime if STRIPE_SECRET_KEY is not set
// Using dynamic import to avoid Cloudflare Workers build issues
export const getStripeInstance = async () => {
  const stripeKey = env.STRIPE_SECRET_KEY;
  
  if (!stripeKey) {
    throw new Error(
      'STRIPE_SECRET_KEY environment variable is not set. ' +
      'Please set it in your .env file (e.g., STRIPE_SECRET_KEY=sk_test_...) ' +
      'or in your hosting provider\'s environment variables.'
    );
  }
  
  // Dynamic import to avoid Cloudflare Workers build issues
  const Stripe = (await import('stripe')).default;
  
  // Initialize Stripe with the secret key from environment variable
  // Using pinned API version expected by installed Stripe typings
  return new Stripe(stripeKey, {
    apiVersion: '2025-12-15.clover',
    typescript: true,
  });
};

/** What a buyer must tick before paying for Cook+ by card. `amount` is what we charge, in cents. */
function renewalAgreement(period: 'annual' | 'monthly', amount: number): string {
  const unit = period === 'annual' ? 'year' : 'month';
  const price = `$${amount % 100 ? (amount / 100).toFixed(2) : amount / 100}`;
  return (
    `I agree that my card is charged today's total now, then ${price} every ${unit} until I cancel. ` +
    `I can cancel on my membership page any time before the renewal date, and keep access until the end of the paid ${unit}. ` +
    'I agree to the [Terms](https://zap.cooking/terms).'
  );
}

/**
 * Create a Stripe checkout session
 * 
 * @param params - Checkout session parameters
 * @returns Stripe checkout session with URL
 */
export async function createCheckoutSession(params: {
  tier: 'cook';
  period: 'annual' | 'monthly';
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
  pubkey?: string;
}): Promise<{ sessionId: string; url: string }> {
  const stripe = await getStripeInstance();
  
  // Pricing configuration (in cents for Stripe)
  const pricing = {
    cook: {
      annual: 4900, // $49.00
      monthly: 499,  // $4.99
    },
  };
  
  const amount = pricing[params.tier][params.period];
  const periodLabel = params.period === 'annual' ? '1 year' : '1 month';
  
  // Create checkout session
  const session = await stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    // Link adds a bank option even when we ask for cards only, and the agreement below is about a card.
    wallet_options: { link: { display: 'never' } },
    // Otherwise Stripe may charge buyers abroad in their own currency, and the agreement names dollars.
    adaptive_pricing: { enabled: false },
    line_items: [
      {
        price_data: {
          currency: 'usd',
          product_data: {
            name: `Zap Cooking Cook+ - ${periodLabel}`,
            description: `Membership subscription for ${periodLabel}`,
          },
          unit_amount: amount,
          recurring: params.period === 'annual'
            ? { interval: 'year' }
            : { interval: 'month' },
        },
        quantity: 1,
      },
    ],
    mode: 'subscription',
    // A code must discount the first payment only ("once"), or the agreement below is wrong.
    allow_promotion_codes: true,
    // Stripe needs a Terms link in our public business details there before it accepts this.
    consent_collection: { terms_of_service: 'required' },
    custom_text: {
      terms_of_service_acceptance: { message: renewalAgreement(params.period, amount) },
    },
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    customer_email: params.customerEmail,
    metadata: {
      tier: params.tier,
      period: params.period,
      ...(params.pubkey ? { pubkey: params.pubkey } : {}),
    },
    // Stripe does not copy session metadata onto the subscription it creates.
    // Renewal invoices carry a snapshot of the SUBSCRIPTION's metadata
    // (invoice.parent.subscription_details.metadata), so without this the
    // invoice.paid handler has a customer and a subscription and no pubkey —
    // no way to identify whose membership to extend.
    subscription_data: {
      metadata: {
        tier: params.tier,
        period: params.period,
        ...(params.pubkey ? { pubkey: params.pubkey } : {}),
      },
    },
  });
  
  if (!session.url) {
    throw new Error('Stripe session created but no URL returned');
  }
  
  return {
    sessionId: session.id,
    url: session.url,
  };
}

