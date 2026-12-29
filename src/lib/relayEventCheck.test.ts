import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK, { NDKEvent, NDKRelay, NDKRelaySet, type NDKFilter } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { get } from 'svelte/store';
import { FakeWebSocket, relay, relays } from './landing/fakeRelay.testutil';
import { createProductPaymentController } from './marketplace/productPayment';
import {
  fetchSellerProducts,
  invalidateProductCache,
  MARKETPLACE_RELAYS
} from './marketplace/products';
import { ndk as siteNdk } from './nostr';
import { clearProfileCache, resolveProfileByPubkey } from './profileResolver';
import type { NostrEvent } from './relayCollect';
import { checkRelayEvents, isSignedEvent } from './relayEventCheck';

const HOME = 'wss://home.example/';
const OTHER = 'wss://other.example/';
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

const ann = generateSecretKey();
const bob = generateSecretKey();
let at = Math.floor(Date.now() / 1000) - 1000;
const sign = (kind: number, content: string, tags: string[][] = [], key = ann): NostrEvent =>
  JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at: at++, tags, content }, key)));
const profile = (lud16: string) => sign(0, JSON.stringify({ name: 'Ann', lud16 }));
/** The same event with other content, under the same id and signature. */
const altered = (e: NostrEvent, content: string): NostrEvent => ({ ...e, content });

/** Remembers its sockets, so a test can send on them itself. */
const sockets: Socket[] = [];
class Socket extends FakeWebSocket {
  sentRequests: string[] = [];
  constructor(url: string) {
    super(url);
    sockets.push(this);
  }
  send(raw: string) {
    const [type, id] = JSON.parse(raw);
    if (type === 'REQ') this.sentRequests.push(id);
    super.send(raw);
  }
}

function setup(urls: string[] = [HOME]) {
  const saved: string[] = [];
  const ndk = new NDK({
    explicitRelayUrls: urls,
    cacheAdapter: {
      locking: false,
      query: async () => {},
      setEvent: async (e: NDKEvent) => void saved.push(e.content)
    } as never
  });
  return { ndk, saved };
}

async function read(ndk: NDK, filter: NDKFilter, urls?: string[]) {
  const shown: string[] = [];
  const set = urls && NDKRelaySet.fromRelayUrls(urls, ndk, true);
  const sub = ndk.subscribe(filter, { closeOnEose: false, groupable: false }, set);
  sub.on('event', (e: NDKEvent) => shown.push(e.content));
  await wait();
  return { shown, sub };
}

describe('events from relays', () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.stubGlobal('WebSocket', Socket);
    checkRelayEvents();
    relays.clear();
    sockets.length = 0;
    clearProfileCache();
  });

  it('shows and saves a signed event', async () => {
    const post = sign(1, 'hello');
    relay(HOME, [post]);
    const { ndk, saved } = setup();
    await ndk.connect(200);
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual(['hello']);
    expect(saved).toEqual(['hello']);
    expect(ndk.subManager.seenEvents.has(post.id)).toBe(true);
    // Checked once, not by NDK again.
    expect(ndk.pool.relays.get(HOME)!.shouldValidateEvent()).toBe(false);
  });

  const sources: [string, string[], string[]?][] = [
    ['a relay the site starts with', [HOME]],
    ['a relay added for one request', [OTHER], [HOME]]
  ];
  for (const [name, start, asked] of sources) {
    it(`checks events from ${name}`, async () => {
      const post = sign(1, 'hello');
      relay(OTHER);
      relay(HOME, [altered(post, 'changed')]);
      const { ndk, saved } = setup(start);
      await ndk.connect(200);
      expect((await read(ndk, { ids: [post.id] }, asked)).shown).toEqual([]);
      expect(saved).toEqual([]);
      expect(ndk.subManager.seenEvents.has(post.id)).toBe(false);
    });
  }

  it('checks a relay made without the pool', async () => {
    const post = sign(1, 'hello');
    relay(HOME, [altered(post, 'changed')]);
    const { ndk } = setup([]);
    const own = new NDKRelay(HOME, undefined, ndk);
    await own.connect(200);
    ndk.pool.addRelay(own, false);
    const { shown } = await read(ndk, { ids: [post.id] }, [HOME]);
    expect(shown).toEqual([]);
  });

  it('takes the signed copy after an altered one, from the same relay', async () => {
    const post = sign(1, 'hello');
    relay(HOME, [altered(post, 'changed'), post]);
    const { ndk, saved } = setup();
    await ndk.connect(200);
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual(['hello']);
    expect(saved).toEqual(['hello']);
  });

  it('takes the signed copy after an altered one, from another relay', async () => {
    const post = sign(1, 'hello');
    relay(OTHER, [altered(post, 'changed')]);
    relay(HOME, [post]).delayMs = 20;
    const { ndk } = setup([HOME, OTHER]);
    await ndk.connect(200);
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual(['hello']);
  });

  it('refuses an altered copy of an event it had before', async () => {
    const post = sign(1, 'hello');
    const { ndk } = setup();
    relay(HOME, [post]);
    await ndk.connect(200);
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual(['hello']);
    relays.get(HOME)!.events = [altered(post, 'changed')];
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual([]);
  });

  it("refuses an event under another event's id", async () => {
    const post = sign(1, 'hello');
    const { ndk } = setup();
    relay(HOME, [{ ...sign(1, 'from Bob', [], bob), id: post.id }]);
    await ndk.connect(200);
    expect((await read(ndk, { ids: [post.id] })).shown).toEqual([]);
  });

  it('checks again when a request is sent again, and hands each event over once', async () => {
    const post = sign(1, 'hello');
    const { ndk } = setup();
    relay(HOME, []);
    await ndk.connect(200);
    let calls = 0;
    const { sub } = await read(ndk, { kinds: [1] });
    const received = sub.eventReceived.bind(sub);
    sub.eventReceived = (...args) => (calls++, received(...args));
    const { openSubs } = ndk.pool.relays.get(HOME)!.connectivity as unknown as {
      openSubs: Map<string, { onevent: unknown }>;
    };
    const receivers = () => [...new Set([...openSubs.values()].map((s) => s.onevent))];
    const [receiver] = receivers();
    // What NDK does after a login.
    ndk.pool.relays.get(HOME)!.emit('authed');
    await wait();
    const socket = sockets[0];
    expect(socket.sentRequests).toHaveLength(2);
    expect(receivers()).toEqual([receiver]);
    const id = socket.sentRequests[1];
    socket.onmessage!({ data: JSON.stringify(['EVENT', id, altered(post, 'changed')]) });
    expect(calls).toBe(0);
    socket.onmessage!({ data: JSON.stringify(['EVENT', id, post]) });
    expect(calls).toBe(1);
  });

  it('keeps showing saved events, which have no signature', async () => {
    const { sig: _sig, ...unsigned } = sign(1, 'saved');
    relay(HOME);
    const { ndk } = setup();
    ndk.cacheAdapter!.query = async (sub) =>
      sub.eventReceived(new NDKEvent(ndk, unsigned as never), undefined, true);
    expect((await read(ndk, { ids: [unsigned.id] })).shown).toEqual(['saved']);
  });

  it('uses the signed profile', async () => {
    const real = profile('ann@example.com');
    const newer = altered(profile(''), JSON.stringify({ lud16: 'changed@example.com' }));
    relay(HOME, [real]).delayMs = 20;
    relay(OTHER, [newer]);
    const { ndk } = setup();
    await ndk.connect(200);
    NDKRelaySet.fromRelayUrls([OTHER], ndk, true);
    await wait();
    const found = await resolveProfileByPubkey(getPublicKey(ann), ndk);
    expect(found?.lud16).toBe('ann@example.com');
    expect(relays.get(OTHER)!.reqs.length).toBeGreaterThan(0);
  });

  describe('in the market', () => {
    const seller = getPublicKey(ann);
    const listing = (tags: string[][] = []) =>
      sign(30402, 'Bread', [
        ['d', 'bread'],
        ['title', 'Bread'],
        ['price', '1000', 'SATS'],
        ['image', 'https://img.example/bread.jpg'],
        ...tags
      ]);

    async function addressFor(product: object) {
      const payment = createProductPaymentController();
      payment.sync({ pubkey: seller, price: 1000, currency: 'SATS', ...product } as never, true);
      await vi.waitFor(() => expect(get(payment.resolvingLightning)).toBe(false));
      await wait(100);
      return get(payment.resolvedLightningAddress);
    }

    it('uses the signed profile', async () => {
      const real = profile('ann@example.com');
      const newer = altered(profile(''), JSON.stringify({ lud16: 'changed@example.com' }));
      relay(HOME, [newer, real]);
      const { ndk } = setup();
      await ndk.connect(200);
      siteNdk.set(ndk);
      expect(await addressFor({ lightningAddress: '' })).toBe('ann@example.com');
    });

    it('takes a listing only when it is signed', async () => {
      const real = listing([['lightning', 'ann@example.com']]);
      const other = listing([['lightning', 'changed@example.com']]);
      invalidateProductCache();
      // The newer one has the older one's signature.
      relay(HOME);
      for (const url of MARKETPLACE_RELAYS) relay(new URL(url).href);
      relay(new URL(MARKETPLACE_RELAYS[0]).href, [{ ...other, sig: real.sig }, real]);
      const { ndk } = setup();
      await ndk.connect(200);
      siteNdk.set(ndk);
      const products = await fetchSellerProducts(ndk, seller);
      expect(products).toHaveLength(1);
      expect(await addressFor(products[0])).toBe('ann@example.com');
    });
  });
});

describe('isSignedEvent', () => {
  it('takes only complete events', () => {
    const post = sign(1, 'hello');
    expect(isSignedEvent(post)).toBe(true);
    const bad = [
      null,
      'text',
      {},
      { ...post, sig: undefined },
      { ...post, sig: '' },
      { ...post, id: post.id.toUpperCase() },
      { ...post, tags: 'x' },
      { ...post, kind: '1' },
      { ...post, created_at: post.created_at + 1 },
      { ...post, pubkey: getPublicKey(bob) }
    ];
    expect(bad.filter(isSignedEvent)).toEqual([]);
  });

  it('refuses another signature on an event it had before, every time', () => {
    const post = sign(1, 'hello');
    const other = { ...post, sig: sign(1, 'x').sig };
    expect([other, other, post, other].map(isSignedEvent)).toEqual([false, false, true, false]);
  });

  it('does not take the word of an event marked as checked', () => {
    const marked = finalizeEvent({ kind: 1, created_at: 1, tags: [], content: 'hello' }, bob);
    expect(isSignedEvent({ ...marked, sig: sign(1, 'x').sig })).toBe(false);
  });
});
