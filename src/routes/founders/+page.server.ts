import { env } from '$env/dynamic/private';
import type { PageServerLoad } from './$types';
import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { pantryUrl } from '$lib/pantry.server';

// Fallback data for local development when API secret is not available
const FALLBACK_FOUNDERS = FIXED_FOUNDERS.map((pubkey, idx) => ({
  number: idx + 1,
  pubkey: pubkey,
  tier: 'genesis_founder',
  joined: null
}));

export const load: PageServerLoad = async ({ fetch, platform, setHeaders }) => {
  // Never let CDN/browser cache an empty founders payload for SPA navigations.
  setHeaders({ 'cache-control': 'private, no-store' });

  // Cloudflare uses platform.env, local dev uses $env
  const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;

  if (!API_SECRET) {
    console.warn('RELAY_API_SECRET not found, using fallback founders data');
    return { founders: FALLBACK_FOUNDERS, foundersAvailable: true };
  }

  try {
    const res = await fetch(pantryUrl('/api/members'), {
      headers: {
        Authorization: `Bearer ${API_SECRET}`
      }
    });

    if (!res.ok) {
      console.error('Founders members API returned', res.status);
      return { founders: [], foundersAvailable: false };
    }

    const data = await res.json();
    if (!data || !Array.isArray(data.members)) {
      console.error('Founders members API returned unexpected payload');
      return { founders: [], foundersAvailable: false };
    }

    // Filter for active Genesis Founders and get only priority ones
    const allFounders = data.members
      .filter((m: any) => {
        if (m.status === 'cancelled') return false;
        const pid = m.payment_id?.toLowerCase() || '';
        return pid.startsWith('genesis_') || pid.startsWith('founder');
      })
      // Remove duplicates by pubkey
      .reduce((acc: any[], m: any) => {
        if (!acc.find((f) => f.pubkey === m.pubkey)) {
          acc.push(m);
        }
        return acc;
      }, []);

    // Helper to extract founder number from payment_id
    const extractFounderNumber = (paymentId: string): number => {
      const normalized = paymentId?.toLowerCase() || '';

      // Handle plain "founder" (with or without trailing underscore) explicitly
      if (normalized === 'founder' || normalized === 'founder_') {
        return 1;
      }

      const match = normalized.match(/(?:genesis_|founder_?)(\d+)/i);
      return match ? parseInt(match[1]) : 999;
    };

    // Separate priority founders from others
    const priorityFoundersList: any[] = [];
    const otherFoundersList: any[] = [];

    for (const member of allFounders) {
      const priorityIndex = FIXED_FOUNDERS.indexOf(member.pubkey);

      if (priorityIndex !== -1) {
        priorityFoundersList.push({
          priorityIndex,
          pubkey: member.pubkey,
          tier: member.tier || 'genesis_founder',
          joined: member.created_at || null
        });
      } else {
        otherFoundersList.push({
          originalNumber: extractFounderNumber(member.payment_id),
          pubkey: member.pubkey,
          tier: member.tier,
          joined: member.created_at
        });
      }
    }

    // Also include priority founders not yet in the API
    for (let i = 0; i < FIXED_FOUNDERS.length; i++) {
      if (!priorityFoundersList.find(f => f.pubkey === FIXED_FOUNDERS[i])) {
        priorityFoundersList.push({
          priorityIndex: i,
          pubkey: FIXED_FOUNDERS[i],
          tier: 'genesis_founder',
          joined: null
        });
      }
    }

    priorityFoundersList.sort((a, b) => a.priorityIndex - b.priorityIndex);
    otherFoundersList.sort((a, b) => a.originalNumber - b.originalNumber);

    const founders = [
      ...priorityFoundersList.map((f, idx) => ({
        number: idx + 1,
        pubkey: f.pubkey,
        tier: f.tier,
        joined: f.joined
      })),
      ...otherFoundersList.map((f) => ({
        number: f.originalNumber,
        pubkey: f.pubkey,
        tier: f.tier,
        joined: f.joined
      }))
    ];

    return { founders, foundersAvailable: true };
  } catch (err) {
    console.error('Failed to load founders:', err);
    return { founders: [], foundersAvailable: false };
  }
};
