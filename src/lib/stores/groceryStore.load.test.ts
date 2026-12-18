/**
 * Loading grocery lists (#1089): real NDK, store and service against small
 * in-process relays. Only sign-in, the relay list and encryption are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { WebSocketServer, type WebSocket as Socket } from 'ws';
import type { AddressInfo } from 'net';

const h = vi.hoisted(() => ({ writeRelays: [] as string[] }));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable(''), ndkReady: Promise.resolve() };
});
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async () => h.writeRelays,
  getInboxRelays: async () => []
}));
vi.mock('$lib/encryptionService', () => ({
  detectEncryptionMethod: () => 'nip44',
  encrypt: async (_to: string, text: string) => ({ ciphertext: text }),
  decrypt: async (_from: string, text: string) => text
}));

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { groceryStore } from './groceryStore';

const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

type StoredEvent = ReturnType<typeof finalizeEvent>;

/** A relay that answers newest first, up to `cap` events per request. */
class TestRelay {
  events: StoredEvent[] = [];
  cap = 500;
  /** Connected, but never answers. */
  silent = false;
  requests = 0;
  private server = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  constructor() {
    this.server.on('connection', (socket) =>
      socket.on('message', (data) => this.handle(socket, JSON.parse(String(data))))
    );
  }
  get url() {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  ready = () => new Promise<void>((resolve) => this.server.once('listening', () => resolve()));
  close() {
    for (const socket of this.server.clients) socket.terminate();
    this.server.close();
  }
  private handle(socket: Socket, [type, id, filter]: [string, unknown, any]) {
    if (this.silent) return;
    if (type === 'EVENT') {
      const event = id as StoredEvent;
      this.events.push(event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      return;
    }
    if (type !== 'REQ') return;
    this.requests += 1;
    const found = this.events
      .filter((e) => !filter.kinds || filter.kinds.includes(e.kind))
      .filter((e) => filter.until === undefined || e.created_at <= filter.until)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, Math.min(filter.limit ?? this.cap, this.cap));
    for (const event of found) socket.send(JSON.stringify(['EVENT', id, event]));
    socket.send(JSON.stringify(['EOSE', id]));
  }
}

const secret = generateSecretKey();
const me = getPublicKey(secret);
const T0 = 1_760_000_000;

function record(d: string, createdAt: number, content: string): StoredEvent {
  return finalizeEvent(
    { kind: 30078, created_at: createdAt, tags: [['d', d]], content },
    secret
  );
}
const listEvent = (id: string, createdAt: number, title = id) =>
  record(
    `grocery-${id}`,
    createdAt,
    JSON.stringify({ id, title, items: [], createdAt, updatedAt: createdAt })
  );
const others = (count: number, from: number) =>
  Array.from({ length: count }, (_, i) => record(`meal-plan-${from + i}`, from + i, '{}'));

let relays: TestRelay[] = [];
let client: NDK;

/** Connect as a cook whose write relays are `count` new test relays. */
async function signIn(count = 1): Promise<TestRelay[]> {
  relays = Array.from({ length: count }, () => new TestRelay());
  await Promise.all(relays.map((r) => r.ready()));
  await useRelays(relays.map((r) => r.url));
  return relays;
}
async function useRelays(urls: string[]) {
  h.writeRelays = urls;
  client = new NDK({
    explicitRelayUrls: urls,
    signer: new NDKPrivateKeySigner(Buffer.from(secret).toString('hex'))
  });
  void client.connect();
  await vi.waitFor(() => expect(client.pool.connectedRelays().length).toBe(relays.length));
  setNdk(client);
  setPubkey(me);
}

const state = () => get(groceryStore) as any;
const ids = () => state().lists.map((l: { id: string }) => l.id).sort();

/** Runs `work` with timers sped up: for relays that never answer. */
async function withoutWaiting(work: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  let done = false;
  const running = work().finally(() => (done = true));
  while (!done) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await running;
  vi.useRealTimers();
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  groceryStore.clear();
});

afterEach(() => {
  vi.useRealTimers();
  setPubkey('');
  for (const relay of client?.pool.relays.values() ?? []) relay.disconnect();
  relays.forEach((r) => r.close());
  relays = [];
  vi.restoreAllMocks();
});

describe('loading every list', () => {
  it('finds lists older than the newest 100 records', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('old', T0), listEvent('new', T0 + 5000), ...others(150, T0 + 100)];
    await groceryStore.load();
    expect(ids()).toEqual(['new', 'old']);
  });

  it('finds more than 100 lists', async () => {
    const [relay] = await signIn();
    relay.events = Array.from({ length: 130 }, (_, i) => listEvent(`l${i}`, T0 + i));
    await groceryStore.load();
    expect(state().lists).toHaveLength(130);
  });
});

describe('when relays do not answer', () => {
  it('says the load failed, not that there are no lists', async () => {
    const [relay] = await signIn();
    relay.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(state().loadFailed).toBe(true);
    expect(state().initialized).toBe(false);
  });

  it('keeps lists already loaded', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0)];
    await groceryStore.load();
    expect(ids()).toEqual(['a']);
    relay.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(ids()).toEqual(['a']);
    expect(state().loadFailed).toBe(true);
  });
});

it('shows the normal empty state for an account with no lists', async () => {
  const [relay] = await signIn();
  relay.events = others(3, T0);
  await groceryStore.load();
  expect(state()).toMatchObject({ lists: [], initialized: true, loading: false, error: null });
  expect(state().loadFailed).toBeFalsy();
});
