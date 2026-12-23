/**
 * Sponsor Record Store (server-side, Cloudflare KV with in-memory dev fallback)
 *
 * Stores sponsor records for custom ad placements on the homepage and feed.
 * Follows the same KV pattern as boostStore.server.ts.
 *
 * KV key scheme:
 *   sponsor:{id}                    → full SponsorRecord JSON       (TTL 35 days)
 *   sponsor-inv:{receiveRequestId}  → sponsor ID string             (TTL 35 days)
 *   sponsor-active-list             → JSON array of active sponsor IDs (no TTL, managed manually)
 *   sponsor-hidden-list             → JSON array of hidden sponsor IDs (no TTL, managed manually)
 */

import { SPONSOR_PRICING, type SponsorTier, type SponsorDurationKey } from '$lib/sponsorPricing';
export { SPONSOR_PRICING, type SponsorTier, type SponsorDurationKey } from '$lib/sponsorPricing';

export interface SponsorRecord {
  id: string;
  title: string;
  description: string;
  imageUrl: string;
  linkUrl: string;
  buyerPubkey: string;
  tier: SponsorTier;
  durationKey: SponsorDurationKey;
  amountSats: number;
  receiveRequestId: string;
  paymentHash: string;
  status: 'pending' | 'active' | 'expired' | 'hidden';
  createdAt: number;
  activatedAt: number | null;
  expiresAt: number | null;
}

/** Matches the shape of the GATED_CONTENT KV binding. */
export type SponsorKV = {
  get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
} | null | undefined;

const KV_TTL_SECONDS = 35 * 24 * 60 * 60; // 35 days — enough headroom for 30-day sponsors activated after a delay

// ── Key helpers ──────────────────────────────────────────────────────
function sponsorKey(id: string) { return `sponsor:${id}`; }
function sponsorInvKey(receiveRequestId: string) { return `sponsor-inv:${receiveRequestId}`; }
const ACTIVE_LIST_KEY = 'sponsor-active-list';
const HIDDEN_LIST_KEY = 'sponsor-hidden-list';

// ── Dev-only in-memory fallback ──────────────────────────────────────
const memSponsors = new Map<string, SponsorRecord>();
const memInvIndex = new Map<string, string>(); // receiveRequestId → sponsor ID
let memActiveList: string[] = [];
let memHiddenList: string[] = [];

/**
 * Store a pending sponsor record (called when invoice is created).
 */
export async function storeSponsor(
  kv: SponsorKV,
  sponsor: SponsorRecord,
): Promise<void> {
  const opts = { expirationTtl: KV_TTL_SECONDS };

  if (kv) {
    await kv.put(sponsorKey(sponsor.id), JSON.stringify(sponsor), opts);
    await kv.put(sponsorInvKey(sponsor.receiveRequestId), sponsor.id, opts);
  } else {
    memSponsors.set(sponsor.id, sponsor);
    memInvIndex.set(sponsor.receiveRequestId, sponsor.id);
  }
}

/**
 * Get a sponsor record by ID.
 */
export async function getSponsor(
  kv: SponsorKV,
  id: string,
): Promise<SponsorRecord | null> {
  if (kv) {
    const raw = await kv.get(sponsorKey(id), 'text') as string | null;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SponsorRecord;
    } catch {
      await kv.delete(sponsorKey(id));
      return null;
    }
  }

  return memSponsors.get(id) ?? null;
}

/**
 * Look up a sponsor ID by receiveRequestId (used by webhooks).
 */
export async function getSponsorByReceiveRequestId(
  kv: SponsorKV,
  receiveRequestId: string,
): Promise<SponsorRecord | null> {
  if (kv) {
    const sponsorId = await kv.get(sponsorInvKey(receiveRequestId), 'text') as string | null;
    if (!sponsorId) return null;
    return getSponsor(kv, sponsorId);
  }

  const sponsorId = memInvIndex.get(receiveRequestId);
  if (!sponsorId) return null;
  return getSponsor(kv, sponsorId);
}

/**
 * Start a sponsor after its payment is confirmed. Safe to call again for the same payment.
 *
 * One payment starts a sponsor once: only a pending one gets a start and an end. For one that
 * is still running, a repeat only puts it back on the active list if it is missing there (the
 * record and the list are two separate saves). One that has ended or is hidden stays as it is.
 *
 * Throws when a save fails, so that the caller answers with an error and is asked again.
 */
export async function activateSponsor(
  kv: SponsorKV,
  sponsorId: string,
): Promise<SponsorRecord | null> {
  const sponsor = await getSponsor(kv, sponsorId);
  if (!sponsor) return null;

  const now = Date.now();

  if (sponsor.status === 'pending') {
    sponsor.status = 'active';
    sponsor.activatedAt = now;
    sponsor.expiresAt = now + SPONSOR_PRICING[sponsor.tier][sponsor.durationKey].durationMs;

    if (kv) {
      await kv.put(sponsorKey(sponsorId), JSON.stringify(sponsor), { expirationTtl: KV_TTL_SECONDS });
    } else {
      memSponsors.set(sponsorId, sponsor);
    }
  } else if (sponsor.status !== 'active' || (sponsor.expiresAt ?? 0) <= now) {
    return sponsor;
  }

  const activeList = await getActiveSponsorIds(kv);
  if (!activeList.includes(sponsorId)) {
    activeList.push(sponsorId);
    if (kv) {
      await kv.put(ACTIVE_LIST_KEY, JSON.stringify(activeList));
    } else {
      memActiveList = activeList;
    }
  }

  return sponsor;
}

/**
 * Get the raw list of active sponsor IDs from KV.
 */
async function getActiveSponsorIds(kv: SponsorKV): Promise<string[]> {
  if (kv) {
    const raw = await kv.get(ACTIVE_LIST_KEY, 'text') as string | null;
    if (!raw) return [];
    try {
      return JSON.parse(raw) as string[];
    } catch {
      return [];
    }
  }
  return [...memActiveList];
}

/**
 * Get all currently active (non-expired) sponsors.
 * Performs lazy expiry: filters out and cleans up expired entries on read.
 * Optionally filter by tier.
 */
export async function getActiveSponsors(kv: SponsorKV, tier?: SponsorTier): Promise<SponsorRecord[]> {
  const ids = await getActiveSponsorIds(kv);
  if (ids.length === 0) return [];

  const now = Date.now();
  const active: SponsorRecord[] = [];
  const expiredIds: string[] = [];

  for (const id of ids) {
    const sponsor = await getSponsor(kv, id);
    if (!sponsor || sponsor.status !== 'active' || (sponsor.expiresAt && sponsor.expiresAt <= now)) {
      expiredIds.push(id);
      // Mark as expired in KV if the record exists
      if (sponsor && sponsor.status === 'active') {
        sponsor.status = 'expired';
        if (kv) {
          await kv.put(sponsorKey(id), JSON.stringify(sponsor), { expirationTtl: KV_TTL_SECONDS });
        } else {
          memSponsors.set(id, sponsor);
        }
      }
    } else {
      if (!tier || sponsor.tier === tier) {
        active.push(sponsor);
      }
    }
  }

  // Clean up expired IDs from the active list
  if (expiredIds.length > 0) {
    const cleanedList = ids.filter((id) => !expiredIds.includes(id));
    if (kv) {
      await kv.put(ACTIVE_LIST_KEY, JSON.stringify(cleanedList));
    } else {
      memActiveList = cleanedList;
    }
  }

  return active;
}

// ── Hidden list helpers ──────────────────────────────────────────────

async function getHiddenSponsorIds(kv: SponsorKV): Promise<string[]> {
  if (kv) {
    const raw = await kv.get(HIDDEN_LIST_KEY, 'text') as string | null;
    if (!raw) return [];
    try {
      return JSON.parse(raw) as string[];
    } catch {
      return [];
    }
  }
  return [...memHiddenList];
}

/**
 * Hide an active sponsor (soft-delete). Sets status to 'hidden',
 * removes from active list, adds to hidden list.
 */
export async function hideSponsor(
  kv: SponsorKV,
  sponsorId: string,
): Promise<SponsorRecord | null> {
  const sponsor = await getSponsor(kv, sponsorId);
  if (!sponsor) return null;

  sponsor.status = 'hidden';
  const opts = { expirationTtl: KV_TTL_SECONDS };

  if (kv) {
    await kv.put(sponsorKey(sponsorId), JSON.stringify(sponsor), opts);

    // Remove from active list
    const activeList = await getActiveSponsorIds(kv);
    const cleanedActive = activeList.filter((id) => id !== sponsorId);
    await kv.put(ACTIVE_LIST_KEY, JSON.stringify(cleanedActive));

    // Add to hidden list
    const hiddenList = await getHiddenSponsorIds(kv);
    if (!hiddenList.includes(sponsorId)) {
      hiddenList.push(sponsorId);
      await kv.put(HIDDEN_LIST_KEY, JSON.stringify(hiddenList));
    }
  } else {
    memSponsors.set(sponsorId, sponsor);
    memActiveList = memActiveList.filter((id) => id !== sponsorId);
    if (!memHiddenList.includes(sponsorId)) {
      memHiddenList.push(sponsorId);
    }
  }

  return sponsor;
}

/**
 * Unhide a sponsor. Sets status back to 'active', removes from hidden list,
 * adds back to active list. Only works if the sponsor hasn't expired.
 */
export async function unhideSponsor(
  kv: SponsorKV,
  sponsorId: string,
): Promise<SponsorRecord | null> {
  const sponsor = await getSponsor(kv, sponsorId);
  if (!sponsor) return null;
  if (sponsor.status !== 'hidden') return sponsor;

  // Don't unhide if expired
  if (sponsor.expiresAt && sponsor.expiresAt <= Date.now()) {
    sponsor.status = 'expired';
    const opts = { expirationTtl: KV_TTL_SECONDS };
    if (kv) {
      await kv.put(sponsorKey(sponsorId), JSON.stringify(sponsor), opts);
    } else {
      memSponsors.set(sponsorId, sponsor);
    }
    // Remove from hidden list
    if (kv) {
      const hiddenList = await getHiddenSponsorIds(kv);
      await kv.put(HIDDEN_LIST_KEY, JSON.stringify(hiddenList.filter((id) => id !== sponsorId)));
    } else {
      memHiddenList = memHiddenList.filter((id) => id !== sponsorId);
    }
    return sponsor;
  }

  sponsor.status = 'active';
  const opts = { expirationTtl: KV_TTL_SECONDS };

  if (kv) {
    await kv.put(sponsorKey(sponsorId), JSON.stringify(sponsor), opts);

    // Remove from hidden list
    const hiddenList = await getHiddenSponsorIds(kv);
    await kv.put(HIDDEN_LIST_KEY, JSON.stringify(hiddenList.filter((id) => id !== sponsorId)));

    // Add back to active list
    const activeList = await getActiveSponsorIds(kv);
    if (!activeList.includes(sponsorId)) {
      activeList.push(sponsorId);
      await kv.put(ACTIVE_LIST_KEY, JSON.stringify(activeList));
    }
  } else {
    memSponsors.set(sponsorId, sponsor);
    memHiddenList = memHiddenList.filter((id) => id !== sponsorId);
    if (!memActiveList.includes(sponsorId)) {
      memActiveList.push(sponsorId);
    }
  }

  return sponsor;
}

/**
 * Get ALL sponsors (active + hidden) for admin view.
 */
export async function getAllSponsors(kv: SponsorKV): Promise<SponsorRecord[]> {
  const activeIds = await getActiveSponsorIds(kv);
  const hiddenIds = await getHiddenSponsorIds(kv);
  const allIds = [...new Set([...activeIds, ...hiddenIds])];

  const sponsors: SponsorRecord[] = [];
  for (const id of allIds) {
    const sponsor = await getSponsor(kv, id);
    if (sponsor) {
      sponsors.push(sponsor);
    }
  }
  return sponsors;
}
