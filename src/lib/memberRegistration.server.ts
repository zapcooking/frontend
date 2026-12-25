import { pantryUrl } from './pantry.server';

/**
 * Auto-claim a NIP-05 identifier for a member.
 *
 * Tries pubkey prefix first, then a fallback with timestamp suffix.
 * Never throws — returns nulls on failure so callers don't need to handle errors.
 */
export async function autoClaimNip05(params: {
  pubkey: string;
  tier: 'cook' | 'pro';
  apiSecret: string;
}): Promise<{ nip05: string | null; nip05Username: string | null }> {
  const { pubkey, tier, apiSecret } = params;

  try {
    const suggestedUsername = pubkey.substring(0, 8).toLowerCase();

    const nip05Res = await fetch(pantryUrl('/api/nip05/claim'), {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: suggestedUsername,
        pubkey,
        tier,
      }),
    });

    if (nip05Res.ok) {
      return {
        nip05: `${suggestedUsername}@zap.cooking`,
        nip05Username: suggestedUsername,
      };
    }

    // If default username fails, try with timestamp suffix
    const fallbackUsername = `${pubkey.substring(0, 6)}${Date.now().toString(36).slice(-2)}`.toLowerCase();

    const fallbackRes = await fetch(pantryUrl('/api/nip05/claim'), {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: fallbackUsername,
        pubkey,
        tier,
      }),
    });

    if (fallbackRes.ok) {
      return {
        nip05: `${fallbackUsername}@zap.cooking`,
        nip05Username: fallbackUsername,
      };
    }

    console.warn('[autoClaimNip05] Could not auto-claim NIP-05');
  } catch (err) {
    console.warn('[autoClaimNip05] NIP-05 auto-claim error:', err);
  }

  return { nip05: null, nip05Username: null };
}
