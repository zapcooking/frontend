import type NDK from '@nostr-dev-kit/ndk';
import { CheckoutStopped, SIGN_AGAIN, TRY_AGAIN, noticeFrom } from './checkoutNotice';
import { signAsMember } from './signAsMember';

async function signedPost(ndk: NDK, path: string, body: unknown): Promise<Response> {
  const text = JSON.stringify(body);
  const authorization = await signAsMember(ndk, path, text);
  if (!authorization) throw new Error(SIGN_AGAIN);
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: text
  });
}

/**
 * The address of a new Stripe checkout. Throws CheckoutStopped if this account
 * shouldn't pay, and otherwise an error whose message can be shown.
 */
export async function startCardCheckout(
  ndk: NDK,
  request: {
    tier: 'cook' | 'pro';
    period: 'annual' | 'monthly';
    successUrl: string;
    cancelUrl: string;
    pubkey: string;
  }
): Promise<string> {
  const response = await signedPost(ndk, '/api/stripe/create-session', request);
  const data = await response.json().catch(() => null);
  const notice = noticeFrom(data);
  if (notice) throw new CheckoutStopped(notice);
  if (!response.ok || !data?.url) throw new Error(data?.error || TRY_AGAIN);
  return data.url;
}

/** The address of the member's Stripe billing page. */
export async function billingPageUrl(
  ndk: NDK,
  pubkey: string,
  returnUrl: string
): Promise<string> {
  const response = await signedPost(ndk, '/api/stripe/create-portal-session', {
    pubkey,
    returnUrl
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.url) {
    throw new Error("We couldn't open your billing page. Please try again.");
  }
  return data.url;
}
