import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import type { NostrEvent } from './relayCollect';
import { sendSigned, signAndSend, type SendSteps } from './signedSend';

const key = generateSecretKey();
const me = getPublicKey(key);
const template = () => ({ kind: 1984, created_at: 1_800_000_000, tags: [], content: 'x' });
const event = finalizeEvent(template(), key) as NostrEvent;
const steps = (o: Partial<SendSteps> = {}): SendSteps => ({
  account: me,
  signer: { sign: async (e: NostrEvent) => finalizeEvent({ ...e }, key).sig } as never,
  currentAccount: () => me,
  relays: { confirm: ['wss://a'], also: [] },
  send: vi.fn(async () => ['wss://a']),
  find: vi.fn(async () => []),
  ...o
});

describe('sendSigned', () => {
  const never = new Promise<never>(() => {});

  it('stops waiting for silent relays once one has it', async () => {
    const publish = (url: string) => (url === 'wss://a' ? Promise.resolve('') : never);
    expect(
      await sendSigned(event, { confirm: ['wss://b', 'wss://a'], also: [] }, 5, publish)
    ).toEqual(['wss://a']);
  });

  it('waits for every relay while none has it', async () => {
    const slow = () => new Promise((r) => setTimeout(r, 30));
    const publish = (url: string) => (url === 'wss://a' ? Promise.reject(new Error('no')) : slow());
    expect(
      await sendSigned(event, { confirm: ['wss://a', 'wss://b'], also: [] }, 5, publish)
    ).toEqual(['wss://b']);
  });

  it("doesn't count the others", async () => {
    const publish = vi.fn((url: string) =>
      url === 'wss://c' ? Promise.resolve('') : Promise.reject(new Error('no'))
    );
    expect(
      await sendSigned(event, { confirm: ['wss://a'], also: ['wss://c'] }, 5, publish)
    ).toEqual([]);
    expect(publish).toHaveBeenCalledWith('wss://c');
  });
});

describe('signAndSend', () => {
  it('sends what the account signed', async () => {
    const s = steps();
    expect(await signAndSend(template, s)).toEqual({ status: 'sent', took: ['wss://a'] });
    expect(vi.mocked(s.send!).mock.calls[0][0].pubkey).toBe(me);
  });

  it('sends nothing if another account is signed in by the time it is signed', async () => {
    let current = me;
    const s = steps({
      currentAccount: () => current,
      signer: {
        sign: async (e: NostrEvent) => {
          current = 'other';
          return finalizeEvent({ ...e }, key).sig;
        }
      } as never
    });
    expect((await signAndSend(template, s)).status).toBe('stopped');
    expect(s.send).not.toHaveBeenCalled();
  });

  it('is unconfirmed if no relay took it, and sends the same event again', async () => {
    const s = steps({ send: vi.fn(async () => []) });
    const first = await signAndSend(template, s);
    if (first.status !== 'unconfirmed') throw new Error(first.status);
    await signAndSend(() => ({ ...template(), content: 'changed' }), s, first.signed);
    const sent = vi.mocked(s.send!).mock.calls.map((c: unknown[]) => (c[0] as NostrEvent).id);
    expect(sent).toEqual([first.signed.id, first.signed.id]);
  });
});
