import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/**
 * Pro Kitchen is no longer for sale. Stripe still sends people back here from
 * card checkouts opened before it closed, and those payments count.
 */
export const load: PageServerLoad = ({ url }) => {
  const sessionId = url.searchParams.get('session_id');
  if (url.searchParams.get('payment') === 'success' && sessionId) {
    const paid = new URLSearchParams({
      tier: 'pro',
      payment_method: 'stripe',
      session_id: sessionId
    });
    throw redirect(302, `/membership/confirmation?${paid}`);
  }
  throw redirect(302, '/membership');
};
