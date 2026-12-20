import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDeadNostrBuildImage } from './lazyLoad';

afterEach(() => vi.unstubAllGlobals());

const answer = (url: string) => {
  const fetch = vi.fn(async () => ({ url, status: 200 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const PHOTO = 'https://image.nostr.build/abc.jpg';

describe('isDeadNostrBuildImage', () => {
  it('spots a deleted photo: the host answers 200 with its 404 art', async () => {
    const fetch = answer('https://cdn.nostr.build/404/v2/nb404_v2_06_lion.jpg');
    expect(await isDeadNostrBuildImage(PHOTO)).toBe(true);
    expect(fetch).toHaveBeenCalledWith(PHOTO, { method: 'HEAD', mode: 'cors' });
  });

  it('keeps a photo that exists, or that could not be checked', async () => {
    answer(PHOTO);
    expect(await isDeadNostrBuildImage(PHOTO)).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await isDeadNostrBuildImage(PHOTO)).toBe(false);
  });

  it('does not ask other hosts', async () => {
    const fetch = answer('x');
    expect(await isDeadNostrBuildImage('https://example.com/a.jpg')).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
