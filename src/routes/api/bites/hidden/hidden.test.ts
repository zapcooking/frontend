import { describe, expect, it, vi } from 'vitest';
import { HIDDEN_BITES } from '$lib/bites/hidden';
import { GET } from './+server';

const get = async () => (await GET({} as Parameters<typeof GET>[0])) as Response;

describe('GET /api/bites/hidden', () => {
  it('is the list the site itself uses, with a format version', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json()).toEqual({ version: 1, ...HIDDEN_BITES });
  });

  it('lists the two accounts hidden from Bites only', async () => {
    const { pubkeys } = await (await get()).json();
    expect(pubkeys).toContain('ddc82ccd725f6af3576f5e236c3ae9fc07519a9caee8c4369030d75a52b7e377');
    expect(pubkeys).toContain('162cea5879eac84cd9054afb298a89503863ce7676e315ef328f9c58605d9499');
  });

  it('carries entries of all three kinds', async () => {
    const list = {
      pubkeys: ['a'.repeat(64)],
      addresses: [`34236:${'b'.repeat(64)}:clip`],
      ids: ['c'.repeat(64)]
    };
    vi.resetModules();
    vi.doMock('$lib/bites/hidden', () => ({ HIDDEN_BITES: list }));
    try {
      const { GET: route } = await import('./+server');
      const res = (await route({} as Parameters<typeof GET>[0])) as Response;
      expect(await res.json()).toEqual({ version: 1, ...list });
    } finally {
      vi.doUnmock('$lib/bites/hidden');
      vi.resetModules();
    }
  });

  it('is never kept long enough to miss a deploy for the hour', async () => {
    const cache = (await get()).headers.get('Cache-Control') ?? '';
    const ages = [...cache.matchAll(/(?:max-age|stale-[a-z-]+)=(\d+)/g)].map((m) => Number(m[1]));
    expect(ages.length).toBeGreaterThan(0);
    expect(ages.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(600);
  });
});

// A mistyped entry hides nothing, here or in the apps, and nobody would notice.
describe('HIDDEN_BITES', () => {
  it('has only entries that can match a clip', () => {
    for (const p of HIDDEN_BITES.pubkeys) expect(p).toMatch(/^[0-9a-f]{64}$/);
    for (const i of HIDDEN_BITES.ids) expect(i).toMatch(/^[0-9a-f]{64}$/);
    for (const a of HIDDEN_BITES.addresses) expect(a).toMatch(/^34236:[0-9a-f]{64}:/);
  });
});
