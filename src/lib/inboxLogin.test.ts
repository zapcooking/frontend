import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const declines = vi.hoisted(() => ({ value: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>({}), userPublickey: writable('') };
});
vi.mock('$lib/savedList', () => ({
  signWithin: async (event: any, signer: any) => {
    if (declines.value) return 'failed';
    await event.sign(signer);
    return 'signed';
  }
}));

import { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { verifyEvent } from 'nostr-tools';
import { ndk, userPublickey } from '$lib/nostr';
import { ASK_AGAIN_MS, inboxLogin } from './inboxLogin';

const URL = 'wss://inbox.test';
let signer = NDKPrivateKeySigner.generate();
let pubkey = '';

/** An extension: it isn't our own key signer, so it may ask the member each time. */
const extension = { user: () => signer.user(), sign: (e: any) => signer.sign(e) };
const setSigner = (s: unknown) => ndk.set({ signer: s } as any);

const wanted = () => true;
const page = { visibilityState: 'visible' };
const place = { pathname: '/messages' };

beforeEach(async () => {
  vi.useFakeTimers();
  signer = NDKPrivateKeySigner.generate(); // a new account, so nothing is remembered
  declines.value = false;
  page.visibilityState = 'visible';
  place.pathname = '/messages';
  vi.stubGlobal('document', page);
  vi.stubGlobal('location', place);
  pubkey = (await signer.user()).pubkey;
  userPublickey.set(pubkey);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('logging in to an inbox', () => {
  it('waits for a signer that is still being set up', async () => {
    setSigner(undefined);
    const login = inboxLogin(pubkey)(URL, 'abc', wanted);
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
    const login = inboxLogin(pubkey)(URL, 'abc', wanted);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await login).toBeNull();

    const second = inboxLogin(pubkey)(URL, 'abc', wanted);
    userPublickey.set('someone else');
    setSigner(signer);
    await vi.advanceTimersByTimeAsync(500);
    expect(await second).toBeNull();
  });

  it('asks an extension again only after a while, with the member on Messages', async () => {
    setSigner(extension);
    expect(await inboxLogin(pubkey)(URL, '1', wanted)).not.toBeNull();
    let answer: unknown = 'waiting';
    void inboxLogin(pubkey)(URL, '2', wanted).then((e) => (answer = e));
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS - 2000);
    expect(answer).toBe('waiting');
    page.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(5000);
    expect(answer).toBe('waiting');
    page.visibilityState = 'visible';
    place.pathname = '/recipes';
    await vi.advanceTimersByTimeAsync(5000);
    expect(answer).toBe('waiting');
    place.pathname = '/messages';
    await vi.advanceTimersByTimeAsync(1000);
    expect(answer).toMatchObject({ kind: 22242, pubkey });
  });

  it("doesn't ask again after they declined, unless they press a button", async () => {
    setSigner(extension);
    declines.value = true;
    expect(await inboxLogin(pubkey)(URL, '1', wanted)).toBeNull();
    declines.value = false;
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS * 2);
    expect(await inboxLogin(pubkey)(URL, '2', wanted)).toBeNull();
    expect(await inboxLogin(pubkey, true)(URL, '3', wanted)).not.toBeNull();
    // Another inbox isn't affected.
    expect(await inboxLogin(pubkey)('wss://other.test', '4', wanted)).not.toBeNull();
  });

  it('asks once, not once per connection that came and went while it waited', async () => {
    let signed = 0;
    setSigner({ ...extension, sign: (e: any) => (signed++, signer.sign(e)) });
    await inboxLogin(pubkey)(URL, '1', wanted);
    signed = 0;
    let gone = false;
    const old = inboxLogin(pubkey)(URL, '2', () => !gone);
    await vi.advanceTimersByTimeAsync(60_000);
    gone = true;
    const next = inboxLogin(pubkey)(URL, '3', wanted);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect(await old).toBeNull();
    expect((await next)?.tags[1]).toEqual(['challenge', '3']);
    expect(signed).toBe(1);
  });

  it('waits for the answer if the connection drops while the signer is asking', async () => {
    let approve = () => {};
    const held = new Promise<void>((ok) => (approve = ok));
    setSigner({ ...extension, sign: async (e: any) => (await held, signer.sign(e)) });
    const first = inboxLogin(pubkey)(URL, '1', wanted);
    await vi.advanceTimersByTimeAsync(1000);
    let second: unknown = 'waiting';
    void inboxLogin(pubkey)(URL, '2', wanted).then((e) => (second = e));
    await vi.advanceTimersByTimeAsync(5000);
    expect(second).toBe('waiting');
    approve();
    expect(await first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS + 1000);
    expect(second).toMatchObject({ kind: 22242 });
  });

  it("never limits a key that's kept here", async () => {
    setSigner(signer);
    for (const c of ['1', '2', '3']) {
      expect(await inboxLogin(pubkey)(URL, c, wanted)).not.toBeNull();
    }
  });
});
