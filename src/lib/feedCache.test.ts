import { describe, it, expect, beforeEach, vi } from 'vitest';
import { writable } from 'svelte/store';

vi.mock('$lib/nostr', () => ({
  ndk: writable({ pool: {} })
}));

vi.mock('./nostr', () => ({
  ndk: writable({ pool: {} })
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { serializeEventForCache, hydrateCachedEvent, feedCacheService } from './feedCache';

describe('feedCache serialization & round-trip', () => {
  beforeEach(() => {
    const store: Record<string, string> = {};
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = String(v);
      },
      removeItem: (k: string) => {
        delete store[k];
      }
    });
  });

  it('serializes circular NDKEvent instances via rawEvent() so JSON.stringify succeeds', () => {
    const circularNdk: Record<string, unknown> = {};
    circularNdk.self = circularNdk; // Simulate real NDK circular graph

    const ev = new NDKEvent(circularNdk as never, {
      id: '1'.repeat(64),
      pubkey: '2'.repeat(64),
      created_at: 1_700_000_000,
      kind: 30023,
      tags: [
        ['d', 'tacos'],
        ['title', 'Street Tacos']
      ],
      content: '## Ingredients\n- Tortillas',
      sig: '3'.repeat(128)
    });

    const raw = serializeEventForCache(ev);
    expect(() => JSON.stringify(raw)).not.toThrow();
    expect(raw.id).toBe('1'.repeat(64));
    expect(raw.tags).toEqual([
      ['d', 'tacos'],
      ['title', 'Street Tacos']
    ]);

    const hydrated = hydrateCachedEvent(raw);
    expect(hydrated).toBeInstanceOf(NDKEvent);
    expect(hydrated.id).toBe('1'.repeat(64));
    expect(hydrated.tagValue('d')).toBe('tacos');
    expect(typeof hydrated.rawEvent).toBe('function');
  });

  it('round-trips recipes through feedCacheService without throwing on circular NDK refs', async () => {
    const circularNdk: Record<string, unknown> = {};
    circularNdk.self = circularNdk;

    const recipe = new NDKEvent(circularNdk as never, {
      id: 'a'.repeat(64),
      pubkey: 'b'.repeat(64),
      created_at: 1_700_000_100,
      kind: 30023,
      tags: [['d', 'ramen'], ['t', 'zapcooking']],
      content: '## Ingredients\n- Noodles',
      sig: 'c'.repeat(128)
    });

    const filter = { kinds: [30023], '#t': ['zapcooking'] };
    await feedCacheService.setCachedFeed([recipe], { filter });
    const cached = await feedCacheService.getCachedFeed({ filter });

    expect(cached).not.toBeNull();
    expect(cached).toHaveLength(1);
    expect(cached![0]).toBeInstanceOf(NDKEvent);
    expect(cached![0].id).toBe('a'.repeat(64));
    expect(cached![0].tagValue('d')).toBe('ramen');
  });
});
