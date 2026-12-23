import { env } from '$env/dynamic/private';
import type { PageServerLoad } from './$types';
import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { pantryUrl } from '$lib/pantry.server';

export const load: PageServerLoad = async ({ fetch, platform, setHeaders }) => {
  // Never let CDN/browser cache an empty founders payload for SPA navigations.
  setHeaders({ 'cache-control': 'private, no-store' });

  // Cloudflare uses platform.env, local dev uses $env
  const API_SECRET = platform?.env?.RELAY_API_SECRET || env.RELAY_API_SECRET;

  if (!API_SECRET) {
    console.error('RELAY_API_SECRET not found');
    return { founders: [], foundersAvailable: false, error: 'Not configured' };
  }

  try {
    const res = await fetch(pantryUrl('/api/members'), {
      headers: {
        'Authorization': `Bearer ${API_SECRET}`
      }
    });

    if (!res.ok) {
      console.error('Founders members API returned', res.status);
      return { founders: [], foundersAvailable: false, error: 'Failed to load' };
    }

    const data = await res.json();
    if (!data || !Array.isArray(data.members)) {
      console.error('Founders members API returned unexpected payload');
      return { founders: [], foundersAvailable: false, error: 'Failed to load' };
    }

    // Filter for active Genesis Founders (both 'genesis_' and 'founder' prefixes)
    const allFounders = data.members
      .filter((m: any) => {
        if (m.status === 'cancelled') return false;
        const pid = m.payment_id?.toLowerCase() || '';
        return pid.startsWith('genesis_') || pid.startsWith('founder');
      })
      // Remove duplicates by pubkey
      .reduce((acc: any[], m: any) => {
        if (!acc.find(f => f.pubkey === m.pubkey)) {
          acc.push(m);
        }
        return acc;
      }, []);

    // Helper to extract founder number from payment_id (for sorting)
    const extractFounderNumber = (paymentId: string): number => {
      const match = paymentId?.match(/(?:genesis_|founder_?)(\d+)/i);
      return match ? parseInt(match[1]) : 999;
    };

    // Separate priority founders from others
    const priorityFoundersList: any[] = [];
    const otherFoundersList: any[] = [];

    for (const member of allFounders) {
      const priorityIndex = FIXED_FOUNDERS.indexOf(member.pubkey);
      
      if (priorityIndex !== -1) {
        // Priority founders - store with their priority index for sorting
        priorityFoundersList.push({
          priorityIndex,
          pubkey: member.pubkey,
          tier: member.tier || 'genesis_founder',
          joined: member.created_at || null
        });
      } else {
        // Other founders - store with original number for sorting
        otherFoundersList.push({
          originalNumber: extractFounderNumber(member.payment_id),
          pubkey: member.pubkey,
          tier: member.tier,
          joined: member.created_at
        });
      }
    }

    // Include the ones Pantry has no Founder record for: their seats are taken too.
    FIXED_FOUNDERS.forEach((pubkey, priorityIndex) => {
      if (!priorityFoundersList.some((f) => f.pubkey === pubkey)) {
        priorityFoundersList.push({ priorityIndex, pubkey, tier: 'genesis_founder', joined: null });
      }
    });

    // Sort priority founders by their index
    priorityFoundersList.sort((a, b) => a.priorityIndex - b.priorityIndex);

    // Sort other founders by their stored number from payment_id (stable ordering)
    otherFoundersList.sort((a, b) => a.originalNumber - b.originalNumber);

    // Build final list: priority founders keep their fixed number, others keep their stored number
    const founders = [
      ...priorityFoundersList.map((f) => ({
        number: f.priorityIndex + 1,
        pubkey: f.pubkey,
        tier: f.tier,
        joined: f.joined
      })),
      ...otherFoundersList.map((f) => ({
        number: f.originalNumber, // Use the number from payment_id (e.g. genesis_5 → #5)
        pubkey: f.pubkey,
        tier: f.tier,
        joined: f.joined
      }))
    ];

    return { founders, foundersAvailable: true };

  } catch (err) {
    console.error('Failed to load founders:', err);
    return { founders: [], foundersAvailable: false, error: 'Failed to load' };
  }
};

