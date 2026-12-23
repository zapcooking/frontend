import { describe, it, expect, vi, beforeEach } from 'vitest';
/**
 * The NIP-51 mute list is fetched after NDK has a connected relay, through
 * the explicit pool relay set with a timeout. On a cold signed-in load it
 * used to go out before any relay was connected: outbox routing found no
 * relay for the author filter ("No relays found for filter"), the request
 * never resolved, and the feed ran without the reader's mutes.
 */
const calls: string[] = [];
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ fake: true }),
    userPublickey: writable('me'),
    ensureNdkConnected: vi.fn(async () => {
      calls.push('connect');
    })
  };
});
vi.mock('$lib/muteToggle', () => ({
  fetchMuteListStrict: vi.fn(async () => {
    calls.push('fetch');
    return { status: 'found', event: { id: 'mutes', kind: 10000 } };
  })
}));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  detectEncryptionMethod: vi.fn()
}));
vi.mock('$lib/ownListEdit', () => ({ editOwnList: vi.fn() }));
import { fetchMuteListWithStatus } from './mutableIntegration';
import { fetchMuteListStrict } from '$lib/muteToggle';

beforeEach(() => {
  calls.length = 0;
  vi.mocked(fetchMuteListStrict).mockClear();
});

describe('fetchMuteListWithStatus', () => {
  it('waits for a connected relay, then asks the pool relays explicitly', async () => {
    const r = await fetchMuteListWithStatus('a'.repeat(64));
    expect(calls).toEqual(['connect', 'fetch']);
    expect(r).toMatchObject({ status: 'found', event: { id: 'mutes' } });
  });

  it('keeps absence and unavailability distinct', async () => {
    const found = await fetchMuteListWithStatus('a'.repeat(64));
    expect(found.status).toBe('found');
    vi.mocked(fetchMuteListStrict).mockResolvedValueOnce({ status: 'absent' });
    expect((await fetchMuteListWithStatus('a'.repeat(64))).status).toBe('absent');
    vi.mocked(fetchMuteListStrict).mockResolvedValueOnce({ status: 'unavailable' });
    expect((await fetchMuteListWithStatus('a'.repeat(64))).status).toBe('unavailable');
  });
});
