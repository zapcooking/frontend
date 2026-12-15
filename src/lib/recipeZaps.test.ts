import { describe, it, expect, beforeEach, vi } from 'vitest';
import { writable } from 'svelte/store';

const { mockFetchEvents } = vi.hoisted(() => ({
  mockFetchEvents: vi.fn()
}));

vi.mock('$lib/nostr', () => ({
  ndk: writable({
    fetchEvents: mockFetchEvents
  })
}));

vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: {
    fromRelayUrls: vi.fn(() => ({}))
  }
}));

vi.mock('$lib/zapAmount', () => ({
  extractZapAmountSats: vi.fn((ev: { _sats?: number }) => ({ sats: ev._sats ?? 0 }))
}));

import { fetchZapTally, clearZapTallyCache, ZAP_AGGREGATOR_RELAYS } from './recipeZaps';

function makeZapEvent(id: string, sats: number, senderPubkey: string) {
  return {
    id,
    _sats: sats,
    tags: [['description', JSON.stringify({ pubkey: senderPubkey })]]
  };
}

describe('recipeZaps', () => {
  beforeEach(() => {
    clearZapTallyCache();
    mockFetchEvents.mockReset();
  });

  it('excludes blocked/unreliable relays from ZAP_AGGREGATOR_RELAYS', () => {
    expect(ZAP_AGGREGATOR_RELAYS).not.toContain('wss://nostr.wine');
    expect(ZAP_AGGREGATOR_RELAYS).not.toContain('wss://offchain.pub');
    expect(ZAP_AGGREGATOR_RELAYS).toContain('wss://nos.lol');
    expect(ZAP_AGGREGATOR_RELAYS).toContain('wss://relay.primal.net');
  });

  it('returns zapIds, includes #a filter when aTag is provided, and deduplicates concurrent callers', async () => {
    let resolveFetch!: (val: Set<unknown>) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    mockFetchEvents.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
          markFetchStarted();
        })
    );

    const aTag = '30023:authorpub:my-recipe';
    // Simulate TotalZaps and TopZappers mounting simultaneously
    const p1 = fetchZapTally('ev-1', 500, 6000, aTag);
    const p2 = fetchZapTally('ev-1', 500, 6000, aTag);

    await fetchStarted;

    resolveFetch(
      new Set([
        makeZapEvent('z1', 21, 'alice'),
        makeZapEvent('z2', 100, 'bob'),
        makeZapEvent('z3', 9, 'alice')
      ])
    );

    const [t1, t2] = await Promise.all([p1, p2]);

    // Only ONE relay query executed for both sibling components
    expect(mockFetchEvents).toHaveBeenCalledTimes(1);
    const [filters] = mockFetchEvents.mock.calls[0];
    expect(filters).toEqual([
      { kinds: [9735], '#e': ['ev-1'], limit: 500 },
      { kinds: [9735], '#a': [aTag], limit: 500 }
    ]);

    expect(t1.totalSats).toBe(130);
    expect(t1.zapCount).toBe(3);
    expect(t1.satsByZapper.get('alice')).toBe(30);
    expect(t1.satsByZapper.get('bob')).toBe(100);
    expect([...t1.zapIds].sort()).toEqual(['z1', 'z2', 'z3']);

    // Cloned per caller so mutating one zapIds set does not corrupt the cache
    t1.zapIds.add('live-z4');
    expect(t2.zapIds.has('live-z4')).toBe(false);
  });

  it('bypasses the short cache when forceRefresh is true', async () => {
    mockFetchEvents.mockResolvedValueOnce(new Set([makeZapEvent('z1', 21, 'alice')]));
    const first = await fetchZapTally('ev-2');
    expect(first.totalSats).toBe(21);

    // Cached call does not re-hit relays
    const cached = await fetchZapTally('ev-2');
    expect(cached.totalSats).toBe(21);
    expect(mockFetchEvents).toHaveBeenCalledTimes(1);

    // forceRefresh bypasses cache
    mockFetchEvents.mockResolvedValueOnce(
      new Set([makeZapEvent('z1', 21, 'alice'), makeZapEvent('z2', 50, 'bob')])
    );
    const refreshed = await fetchZapTally('ev-2', 500, 6000, undefined, true);
    expect(refreshed.totalSats).toBe(71);
    expect(mockFetchEvents).toHaveBeenCalledTimes(2);
  });
});
