/**
 * Reading published Nourish analyses for the draft: one batched REQ by
 * d-tag, service account only, current prompt version only, read-only
 * (never /api/nourish, never the Nourish cache's write path).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nourish/nourishDiscovery', () => ({ ensurePantryRelaySet: vi.fn(async () => 'pantry-set') }));
const setNourishScores = vi.fn();
vi.mock('$lib/nourish/cache', () => ({ getNourishCache: vi.fn(() => null), setNourishScores }));

const { nourishLookupDeps, lookupKetoEvidence } = await import('./nourishLookup');
const { NOURISH_SERVICE_PUBKEY } = await import('$lib/nourish/types');

const AUTHOR = 'c0'.repeat(32);
const a = (d: string) => `30023:${AUTHOR}:${d}`;

function analysis(d: string, carbs: number, opts: { pubkey?: string; version?: string; hash?: string; createdAt?: number } = {}) {
  return {
    pubkey: opts.pubkey ?? NOURISH_SERVICE_PUBKEY,
    created_at: opts.createdAt ?? 100,
    id: `ev-${d}-${carbs}`,
    tags: [
      ['d', `nourish:30023:${AUTHOR}:${d}`],
      ['content_hash', opts.hash ?? `hash-${d}`],
      ['prompt_version', opts.version ?? '4']
    ],
    content: JSON.stringify({
      overall: { score: 7 },
      macros: {
        perServing: { kcal: 400, protein_g: 30, carbs_g: carbs, fat_g: 20 },
        servingsUsed: 4,
        servingsParsed: true,
        confidence: 'estimate',
        method: 'llm-per100g-v1'
      }
    })
  };
}

describe('published Nourish analyses', () => {
  it('asks once by d-tag from the service account and keeps only current-version estimates', async () => {
    const fetchEvents = vi.fn(async () => new Set([
      analysis('salmon', 6),
      analysis('stew', 30, { version: '3' }), // older prompt: no macros contract
      analysis('fake', 1, { pubkey: 'ee'.repeat(32) }), // not the service account
      analysis('salmon', 9, { createdAt: 50 }) // older duplicate loses
    ]));
    const deps = nourishLookupDeps({ fetchEvents } as never);
    const out = await deps.fetchPublished([
      { a: a('salmon'), pubkey: AUTHOR, dTag: 'salmon' },
      { a: a('stew'), pubkey: AUTHOR, dTag: 'stew' },
      { a: a('fake'), pubkey: AUTHOR, dTag: 'fake' }
    ]);
    expect(fetchEvents).toHaveBeenCalledTimes(1);
    expect((fetchEvents.mock.calls[0] as unknown[])[0]).toEqual({
      kinds: [30078],
      authors: [NOURISH_SERVICE_PUBKEY],
      '#d': [`nourish:30023:${AUTHOR}:salmon`, `nourish:30023:${AUTHOR}:stew`, `nourish:30023:${AUTHOR}:fake`]
    });
    expect([...out.keys()]).toEqual([a('salmon')]);
    expect(out.get(a('salmon'))?.macros?.perServing.carbs_g).toBe(6);
    expect(setNourishScores).not.toHaveBeenCalled();
  });

  it('an estimate for another version of the recipe is stale; a failed fetch means missing', async () => {
    const deps = {
      readDevice: () => null,
      fetchPublished: vi.fn(async () => {
        const deps2 = nourishLookupDeps({ fetchEvents: async () => new Set([analysis('salmon', 6)]) } as never);
        return deps2.fetchPublished([{ a: a('salmon'), pubkey: AUTHOR, dTag: 'salmon' }]);
      })
    };
    const ev = await lookupKetoEvidence(
      [
        { a: a('salmon'), tags: ['Keto'], contentHash: 'hash-of-todays-text' },
        { a: a('stew'), tags: [], contentHash: 'x' }
      ],
      deps
    );
    expect(ev.get(a('salmon'))).toEqual({
      authorTag: 'Keto',
      carbs: { grams: 6, confidence: 'estimate', servingsParsed: true, stale: true, source: 'nourish' }
    });
    expect(ev.get(a('stew'))).toEqual({ authorTag: null, carbs: null });

    const failing = await lookupKetoEvidence([{ a: a('stew'), tags: [] }], {
      readDevice: () => null,
      fetchPublished: async () => {
        throw new Error('relay down');
      }
    });
    expect(failing.get(a('stew'))).toEqual({ authorTag: null, carbs: null });
  });
});
