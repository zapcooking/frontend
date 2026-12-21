/** Pressing the buttons: what gets published where, and when it stops. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const CLOSING = 'wss://auth.nostr1.com';
const OURS = 'wss://inbox.zap.cooking';

const state = vi.hoisted(() => ({
  tags: [] as string[][],
  readable: true,
  accepts: (_url: string): boolean => true,
  published: [] as string[][],
  queried: [] as string[]
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>({}), userPublickey: writable('') };
});
vi.mock('$lib/nip65Routing', () => ({
  listRelayUrlsFrom: async (w: string[]) => [...w, 'wss://c']
}));
vi.mock('$lib/savedList', async (original: () => Promise<object>) => ({
  ...(await original()),
  discoverOwnWriteRelays: async () => ({ status: 'known', write: ['wss://a', 'wss://b'] }),
  queryRelayNewest: async (url: string) => ({
    url,
    ok: state.readable,
    list: state.readable
      ? { kind: 10050, pubkey: get(userPublickey), created_at: 1, content: '', tags: state.tags }
      : null
  })
}));
vi.mock('$lib/inboxClient', async (original: () => Promise<object>) => ({
  ...(await original()),
  InboxRelay: class {
    sent: any[] = [];
    constructor(readonly url: string) {}
    async query() {
      state.queried.push(this.url);
      return { complete: true, events: this.sent };
    }
    async publish(e: any) {
      this.sent.push(e);
      return { ok: true };
    }
    close() {}
  }
}));

import { NDKEvent, NDKPrivateKeySigner, NDKRelaySet } from '@nostr-dev-kit/ndk';
import { ndk, userPublickey } from '$lib/nostr';
import { copyOldMessages, inboxMove, moveInbox } from './inboxMove';

const relayTag = (url: string) => ['relay', url];
let pubkey = '';

beforeEach(async () => {
  const signer = NDKPrivateKeySigner.generate();
  pubkey = (await signer.user()).pubkey;
  ndk.set({ signer } as any);
  userPublickey.set(pubkey);
  Object.assign(state, {
    tags: [relayTag(CLOSING)],
    readable: true,
    accepts: () => true,
    published: [],
    queried: []
  });
  vi.spyOn(NDKRelaySet, 'fromRelayUrls').mockImplementation(
    (urls: string[]) => ({ size: urls.length, urls: [...urls] }) as any
  );
  // Like NDK: tells the event about each relay that accepts it, and fails if none does.
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (
    this: NDKEvent,
    set: any
  ) {
    state.published.push(set.urls);
    const ok = set.urls.filter(state.accepts);
    ok.forEach(() => this.emit('relay:published'));
    if (ok.length === 0) throw new Error('Not enough relays received the event');
    return new Set(ok) as any;
  });
});
afterEach(() => vi.restoreAllMocks());

describe('moving', () => {
  it('saves the list on public relays first, then on both inbox relays', async () => {
    const onMoved = vi.fn();
    await moveInbox(pubkey, onMoved);
    expect(state.published).toHaveLength(2);
    expect(state.published[0]).not.toContain(CLOSING);
    expect(state.published[0]).not.toContain(OURS);
    for (const url of ['wss://a', 'wss://b', 'wss://c']) expect(state.published[0]).toContain(url);
    expect([...state.published[1]].sort()).toEqual([CLOSING, OURS]);
    expect(onMoved).toHaveBeenCalledOnce();
    expect(get(inboxMove)).toMatchObject({ step: 'done', moved: true });
  });

  it("isn't saved when only the two inbox relays would accept the list", async () => {
    state.accepts = (url: string) => url === CLOSING || url === OURS;
    const onMoved = vi.fn();
    await moveInbox(pubkey, onMoved);
    expect(get(inboxMove)).toEqual({ step: 'offer', others: false, problem: 'not-saved' });
    // Ours must not have it either, or the move would never be offered again.
    expect(state.published).toHaveLength(1);
    expect(onMoved).not.toHaveBeenCalled();
    expect(state.queried).not.toContain(CLOSING); // nothing copied
  });

  it('stops if they picked another inbox since the offer', async () => {
    state.tags = [relayTag('wss://elsewhere')];
    await moveInbox(pubkey, vi.fn());
    expect(get(inboxMove)).toEqual({ step: 'changed' });
    expect(state.published).toEqual([]);
    expect(state.queried).not.toContain(CLOSING);
  });
});

describe('only copying', () => {
  it('copies when the list has our relay, or cannot be read right now', async () => {
    state.tags = [relayTag(OURS)];
    await copyOldMessages(pubkey);
    expect(get(inboxMove)).toMatchObject({ step: 'done', moved: false });
    state.readable = false;
    state.queried = [];
    await copyOldMessages(pubkey);
    expect(state.queried).toContain(CLOSING);
  });

  it('stops if they picked another inbox since the offer', async () => {
    state.tags = [relayTag('wss://elsewhere')];
    await copyOldMessages(pubkey);
    expect(get(inboxMove)).toEqual({ step: 'changed' });
    expect(state.queried).toEqual([]);
  });
});
