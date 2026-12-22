import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const publish = vi.fn(async () => new Set());
const ndk: Record<string, unknown> = {};
vi.mock('$lib/nostr', () => ({
  ndk: { subscribe: (run: (v: unknown) => void) => (run(ndk), () => {}) }
}));
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => ({}) }));
vi.mock('$lib/outboxPublish', () => ({ outboxRelaySet: async () => undefined }));
vi.mock('$lib/encryptionService', () => ({
  decrypt: vi.fn(),
  encrypt: async () => ({ ciphertext: 'secret' }),
  detectEncryptionMethod: vi.fn()
}));
vi.mock('$lib/muteListStore', () => ({
  muteListStore: { invalidate: vi.fn(), load: vi.fn(), applyLocalMute: vi.fn() }
}));
const { NDKEvent } = await import('@nostr-dev-kit/ndk');
vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(function (this: { pubkey: string }) {
  return publish(this as never) as never;
} as never);
const { setPubkeyMuted, setEventMuted } = await import('./muteToggle');

const mine = generateSecretKey();
const me = getPublicKey(mine);
const signerFor = (key: Uint8Array) => ({
  user: async () => ({ pubkey: getPublicKey(key) }),
  sign: async (e: never) => finalizeEvent({ ...(e as object) } as never, key).sig
});

beforeEach(() => {
  publish.mockClear();
  ndk.subscribe = () => {
    const sub = Object.assign(new EventEmitter(), { stop: () => {} });
    queueMicrotask(() => {
      sub.emit('event', { kind: 10000, pubkey: me, created_at: 1, tags: [['p', 'c'.repeat(64)]] });
      sub.emit('eose');
    });
    return sub;
  };
});

describe('muting after an account switch', () => {
  it('publishes the list as the account that muted', async () => {
    ndk.signer = signerFor(mine);
    await setPubkeyMuted(me, 'a'.repeat(64), true);
    expect((publish.mock.calls as unknown as [{ pubkey: string }][])[0][0].pubkey).toBe(me);
  });

  it("never publishes it as someone else's list", async () => {
    ndk.signer = signerFor(generateSecretKey());
    await expect(setPubkeyMuted(me, 'a'.repeat(64), true)).rejects.toThrow();
    await expect(setEventMuted(me, 'b'.repeat(64), true)).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
  });
});
