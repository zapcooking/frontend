import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>({}), userPublickey: writable('') };
});
vi.mock('$lib/savedList', () => ({
  signWithin: async (event: any, signer: any) => {
    await event.sign(signer);
    return 'signed';
  }
}));

import { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { verifyEvent } from 'nostr-tools';
import { ndk, userPublickey } from '$lib/nostr';
import { resetAuthPromptsForTests } from './relayAuthScope';
import { inboxLogin } from './inboxLogin';

const URL = 'wss://inbox.test';
const signer = NDKPrivateKeySigner.generate();
let pubkey = '';

/** An extension: it isn't our own key signer, so it may ask the member each time. */
const extension = { user: () => signer.user(), sign: (e: any) => signer.sign(e) };
const setSigner = (s: unknown) => ndk.set({ signer: s } as any);

beforeEach(async () => {
  vi.useFakeTimers();
  pubkey = (await signer.user()).pubkey;
  userPublickey.set(pubkey);
  resetAuthPromptsForTests();
});
afterEach(() => vi.useRealTimers());

describe('logging in to an inbox', () => {
  it('waits for a signer that is still being set up', async () => {
    setSigner(undefined);
    const login = inboxLogin(pubkey)(URL, 'abc');
    await vi.advanceTimersByTimeAsync(3000);
    setSigner(signer);
    await vi.advanceTimersByTimeAsync(500);
    const event = await login;
    expect(event && verifyEvent(event)).toBe(true);
    expect(event).toMatchObject({ kind: 22242, pubkey });
    expect(event?.tags).toEqual([
      ['relay', URL],
      ['challenge', 'abc']
    ]);
  });

  it('gives up when no signer appears, or the member logs out', async () => {
    setSigner(undefined);
    const login = inboxLogin(pubkey)(URL, 'abc');
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await login).toBeNull();

    const second = inboxLogin(pubkey)(URL, 'abc');
    userPublickey.set('someone else');
    setSigner(signer);
    await vi.advanceTimersByTimeAsync(500);
    expect(await second).toBeNull();
  });

  it('asks an extension once per page load, unless the member pressed a button', async () => {
    setSigner(extension);
    expect(await inboxLogin(pubkey)(URL, '1')).not.toBeNull();
    expect(await inboxLogin(pubkey)(URL, '2')).toBeNull();
    expect(await inboxLogin(pubkey, true)(URL, '3')).not.toBeNull();
  });
});
