import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type NDK from '@nostr-dev-kit/ndk';

const whenUnlocked = vi.hoisted(() => vi.fn());
vi.mock('./auth/sessionReady', () => ({ whenUnlocked }));
vi.mock('./nip98', () => ({ signNip98AuthHeader: vi.fn() }));
import { signNip98AuthHeader } from './nip98';
import { loadCheffyTrial } from './cheffyTrialClient';

const fetchMock = vi.fn();
const ndk = {} as NDK;
beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://zap.cooking' } });
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(signNip98AuthHeader).mockReset().mockResolvedValue('Nostr signed');
  whenUnlocked.mockReset().mockResolvedValue(undefined);
  fetchMock
    .mockReset()
    .mockResolvedValue({ ok: true, json: async () => ({ remaining: 2, limit: 3 }) });
});
afterEach(() => vi.unstubAllGlobals());

describe('account trial status', () => {
  it('signs the exact status request and prevents cached account allowances', async () => {
    expect(await loadCheffyTrial(ndk, 'a')).toBe(2);
    expect(signNip98AuthHeader).toHaveBeenCalledWith(ndk, {
      method: 'POST',
      url: 'https://zap.cooking/api/zappy/trial-status',
      bodyString: '{}'
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/zappy/trial-status', {
      method: 'POST',
      cache: 'no-store',
      body: '{}',
      headers: { 'Content-Type': 'application/json', Authorization: 'Nostr signed' }
    });
  });

  for (const remaining of [-1, 4, 1.5, '3', undefined]) {
    it(`rejects an invalid remaining allowance: ${remaining}`, async () => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ remaining }) });
      await expect(loadCheffyTrial(ndk, 'a')).rejects.toThrow('could not be checked');
    });
  }

  it('does not infer allowance from a service failure', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'unavailable' }) });
    await expect(loadCheffyTrial(ndk, 'a')).rejects.toThrow('could not be checked');
  });

  it('never sends an unsigned fallback when signing is rejected', async () => {
    vi.mocked(signNip98AuthHeader).mockRejectedValue(new Error('Signing declined'));
    await expect(loadCheffyTrial(ndk, 'a')).rejects.toThrow('Signing declined');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('signs nothing until the account is unlocked', async () => {
    let unlock = () => {};
    whenUnlocked.mockReturnValue(new Promise<void>((resolve) => (unlock = resolve)));
    const answer = loadCheffyTrial(ndk, 'a');
    await new Promise((resolve) => setTimeout(resolve));
    expect(whenUnlocked).toHaveBeenCalledWith('a');
    expect(signNip98AuthHeader).not.toHaveBeenCalled();
    unlock();
    expect(await answer).toBe(2);
  });

  it('fails when the account turns out not to be signed in', async () => {
    whenUnlocked.mockRejectedValue(new Error('Not signed in'));
    await expect(loadCheffyTrial(ndk, 'a')).rejects.toThrow('Not signed in');
    expect(signNip98AuthHeader).not.toHaveBeenCalled();
  });
});
