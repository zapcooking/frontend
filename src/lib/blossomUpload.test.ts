import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

import {
  normalizeBlossomServerUrl,
  buildBlossomServerListTags,
  mirrorToBlossomServer
} from './blossomUpload';

describe('blossomUpload BUD-03 / BUD-04 helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes https:// Blossom server URLs and rejects http/invalid ones', () => {
    expect(normalizeBlossomServerUrl('https://Blossom.Primal.Net/')).toBe('https://blossom.primal.net');
    expect(normalizeBlossomServerUrl('https://cdn.example.com/media/')).toBe('https://cdn.example.com/media');
    expect(normalizeBlossomServerUrl('http://insecure.example.com')).toBeNull();
    expect(normalizeBlossomServerUrl('not-a-url')).toBeNull();
  });

  it('builds deduplicated BUD-03 kind:10063 server tags', () => {
    expect(
      buildBlossomServerListTags([
        'https://blossom.primal.net/',
        'https://blossom.primal.net',
        'https://cdn.satellite.earth',
        'http://bad.example'
      ])
    ).toEqual([
      ['server', 'https://blossom.primal.net'],
      ['server', 'https://cdn.satellite.earth']
    ]);
  });

  it('mirrors via PUT /mirror and falls back to PUT /upload on 404', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ url: 'https://backup.example/abc' }), { status: 200 }));

    const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
    const ok = await mirrorToBlossomServer(
      'https://backup.example',
      'https://primary.example/abc',
      'Nostr token',
      file
    );

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://backup.example/mirror');
    expect(fetchMock.mock.calls[1][0]).toBe('https://backup.example/upload');
  });
});
