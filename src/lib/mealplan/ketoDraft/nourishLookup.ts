/**
 * Read existing Nourish carb estimates for draft candidates. Read-only.
 *
 * Order: this device's Nourish cache, then the published Nourish analyses
 * (kind 30078 from the Zap Cooking service account on the pantry relay),
 * fetched in a few batched REQs by d-tag. It never calls /api/nourish,
 * never computes or publishes a score, and never writes the Nourish cache,
 * so public scores and publishing are untouched. Recipes with no analysis
 * show "No Nourish nutrition estimate yet".
 */

import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { parseCoordinate } from '$lib/coordinate';
import { getNourishCache } from '$lib/nourish/cache';
import { ensurePantryRelaySet } from '$lib/nourish/nourishDiscovery';
import { buildNourishDTag, parseNourishEvent } from '$lib/nourish/nourishRelay';
import {
  NOURISH_PROMPT_VERSION,
  NOURISH_SERVICE_PUBKEY,
  type NourishMacros
} from '$lib/nourish/types';
import { authorKetoTag, carbEstimateFromMacros, usableCarbs, type CarbEstimate, type KetoEvidence } from './evidence';

export interface StoredEstimate {
  macros?: NourishMacros;
  contentHash?: string;
}

export interface CarbLookupDeps {
  /** This device's cached score for the current prompt version, or null. */
  readDevice(pubkey: string, dTag: string): StoredEstimate | null;
  /** Published analyses for the current prompt version, keyed by recipe coordinate. */
  fetchPublished(coords: Array<{ a: string; pubkey: string; dTag: string }>): Promise<Map<string, StoredEstimate>>;
}

export interface EvidenceCandidate {
  a: string;
  tags: string[];
  /** SHA-256 of the recipe content as discovered now. */
  contentHash?: string | null;
}

function bestOf(a: CarbEstimate | null, b: CarbEstimate | null): CarbEstimate | null {
  if (!a) return b;
  if (!b) return a;
  const ua = usableCarbs({ authorTag: null, carbs: a }) !== null;
  const ub = usableCarbs({ authorTag: null, carbs: b }) !== null;
  return ua || !ub ? a : b;
}

export async function lookupKetoEvidence(
  candidates: readonly EvidenceCandidate[],
  deps: CarbLookupDeps
): Promise<Map<string, KetoEvidence>> {
  const out = new Map<string, KetoEvidence>();
  const needPublished: Array<{ a: string; pubkey: string; dTag: string }> = [];
  const device = new Map<string, CarbEstimate | null>();

  for (const c of candidates) {
    const coord = parseCoordinate(c.a);
    let est: CarbEstimate | null = null;
    if (coord?.identifier) {
      const stored = deps.readDevice(coord.pubkey, coord.identifier);
      est = carbEstimateFromMacros(stored?.macros, { recipeHash: c.contentHash, scoreHash: stored?.contentHash }, 'device');
      if (!est || usableCarbs({ authorTag: null, carbs: est }) === null) {
        needPublished.push({ a: c.a, pubkey: coord.pubkey, dTag: coord.identifier });
      }
    }
    device.set(c.a, est);
  }

  let published = new Map<string, StoredEstimate>();
  if (needPublished.length) {
    try {
      published = await deps.fetchPublished(needPublished);
    } catch {
      published = new Map();
    }
  }

  for (const c of candidates) {
    const stored = published.get(c.a);
    const fromRelay = stored
      ? carbEstimateFromMacros(stored.macros, { recipeHash: c.contentHash, scoreHash: stored.contentHash }, 'nourish')
      : null;
    out.set(c.a, { authorTag: authorKetoTag(c.tags), carbs: bestOf(device.get(c.a) ?? null, fromRelay) });
  }
  return out;
}

const BATCH = 100;
const TIMEOUT_MS = 6000;

/** Default deps: the real Nourish cache and the pantry relay. */
export function nourishLookupDeps(ndk: NDK): CarbLookupDeps {
  return {
    readDevice(pubkey, dTag) {
      const entry = getNourishCache({ recipePubkey: pubkey, recipeDTag: dTag, promptVersion: NOURISH_PROMPT_VERSION });
      return entry ? { macros: entry.macros, contentHash: entry.contentHash } : null;
    },
    async fetchPublished(coords) {
      const byDTag = new Map(coords.map((c) => [buildNourishDTag(c.pubkey, c.dTag), c.a]));
      const relaySet = await ensurePantryRelaySet(ndk);
      const out = new Map<string, StoredEstimate & { createdAt: number }>();
      const keys = [...byDTag.keys()];
      for (let i = 0; i < keys.length; i += BATCH) {
        const filter = { kinds: [30078], authors: [NOURISH_SERVICE_PUBKEY], '#d': keys.slice(i, i + BATCH) };
        const events = await Promise.race([
          ndk.fetchEvents(filter as never, undefined, relaySet),
          new Promise<Set<NDKEvent>>((resolve) => setTimeout(() => resolve(new Set()), TIMEOUT_MS))
        ]);
        for (const event of events) {
          if (event.pubkey !== NOURISH_SERVICE_PUBKEY) continue;
          const d = event.tags.find((t) => t[0] === 'd')?.[1];
          const a = d ? byDTag.get(d) : undefined;
          if (!a) continue;
          const parsed = parseNourishEvent(event);
          if (!parsed || parsed.promptVersion !== NOURISH_PROMPT_VERSION || !parsed.macros) continue;
          const prev = out.get(a);
          if (prev && prev.createdAt >= parsed.createdAt) continue;
          out.set(a, { macros: parsed.macros, contentHash: parsed.contentHash, createdAt: parsed.createdAt });
        }
      }
      return out;
    }
  };
}
