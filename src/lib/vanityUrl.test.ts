import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearVanityDirectoryCache, resolveVanityShareUrl } from './vanityUrl';

const DANIEL = 'ee6ea13a'.padEnd(64, 'a');
const OTHER = 'ff'.padEnd(64, '0');
let names: Record<string, unknown>;
const fetchMock = vi.fn(async (input: string) => {
  const pubkey = new URL(input, 'https://zap.cooking').searchParams.get('pubkey') ?? '';
  return Response.json({ name: names[pubkey] ?? null });
});

beforeEach(() => {
  names = { [DANIEL]: 'daniel' };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearVanityDirectoryCache();
});

describe('resolveVanityShareUrl', () => {
  it('returns the vanity URL for an author with a name', async () => {
    expect(await resolveVanityShareUrl(DANIEL, 'my-article')).toBe(
      'https://zap.cooking/daniel/my-article'
    );
  });

  it('returns empty string for an author without one', async () => {
    expect(await resolveVanityShareUrl(OTHER, 'my-article')).toBe('');
  });

  it('asks once per author', async () => {
    await Promise.all([resolveVanityShareUrl(DANIEL, 'a'), resolveVanityShareUrl(DANIEL, 'b')]);
    expect(await resolveVanityShareUrl(OTHER, 'a')).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("ignores a malformed name, and one that is a page's", async () => {
    for (const name of ['UPPER CASE', 'recipe', 7]) {
      clearVanityDirectoryCache();
      names[DANIEL] = name;
      expect(await resolveVanityShareUrl(DANIEL, 'my-article')).toBe('');
    }
  });

  it('returns empty string when the lookup fails, and asks again next time', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    expect(await resolveVanityShareUrl(DANIEL, 'a')).toBe('');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    expect(await resolveVanityShareUrl(DANIEL, 'a')).toBe('');
    expect(await resolveVanityShareUrl(DANIEL, 'a')).toBe('https://zap.cooking/daniel/a');
  });

  it('returns empty string for missing inputs', async () => {
    expect(await resolveVanityShareUrl('', 'slug')).toBe('');
    expect(await resolveVanityShareUrl(DANIEL, '')).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
