import { describe, it, expect, vi } from 'vitest';

/**
 * The private relay list (kind 10013) is cached for five minutes. The
 * cache belongs to the account it was read for: after switching accounts,
 * the next account's drafts must go to its own relays, not the last one's.
 */

vi.mock('$app/environment', () => ({ browser: true }));

const { fakeNdk } = vi.hoisted(() => ({
  fakeNdk: { fetchEvents: null as unknown }
}));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable(fakeNdk),
    ndkReady: Promise.resolve(),
    userPublickey: writable(''),
    getNdkInstance: () => fakeNdk
  };
});
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) })
}));
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/parser', () => ({ parseMarkdownToEditorHtml: (md: string) => md }));

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
// Each account's list, as plain relay tags (the unencrypted form).
const lists: Record<string, string> = { [A]: 'wss://a-private.test', [B]: 'wss://b-private.test' };

describe('private relay list cache', () => {
  it("is per account: switching accounts never returns the other account's relays", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fakeNdk.fetchEvents = vi.fn(async (filter: { authors: string[] }) => {
      const who = filter.authors[0];
      return new Set([{ pubkey: who, kind: 10013, created_at: 1, content: '', tags: [['relay', lists[who]]] }]);
    });
    const { getPrivateRelays } = await import('./nip37DraftService');

    expect(await getPrivateRelays(A)).toEqual(['wss://a-private.test']);
    expect(await getPrivateRelays(B)).toEqual(['wss://b-private.test']);
    // And each is still cached for its own account.
    const calls = (fakeNdk.fetchEvents as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(await getPrivateRelays(B)).toEqual(['wss://b-private.test']);
    expect((fakeNdk.fetchEvents as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
  });
});
