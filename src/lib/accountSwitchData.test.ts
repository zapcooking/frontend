import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import type { Notification } from './notificationStore';

// What one account had on screen must not be there for the next: its
// notifications, messages and mutes. Real stores; relays and storage stand in.

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const SENDER = 'c'.repeat(64);

const h = vi.hoisted(() => ({
  account: null as unknown as Writable<string>,
  /** Which mute list each account has on relays, and a way to hold the answer back. */
  mutes: {} as Record<string, string[]>,
  muteFetch: Promise.resolve() as Promise<unknown>,
  inbox: Promise.resolve([]) as Promise<string[]>,
  decrypt: (async () => null) as (id: string) => Promise<null>
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  h.account = writable('');
  return { ndk: writable({}), userPublickey: h.account };
});
vi.mock('$lib/mutableIntegration', () => ({
  fetchMuteListWithStatus: async (pubkey: string) => {
    await h.muteFetch;
    return { status: 'found', event: { pubkey } };
  },
  parseMuteListEvent: async ({ pubkey }: { pubkey: string }) => ({
    pubkeys: (h.mutes[pubkey] ?? []).map((value: string) => ({ type: 'pubkey', value, private: false })),
    words: [],
    tags: [],
    threads: []
  })
}));
vi.mock('$lib/reads/moderationClient', async () => {
  const { writable } = await import('svelte/store');
  return { readsModerationVersion: writable(0), isBlockedReadsPointerClient: () => false };
});
vi.mock('$lib/relayListCache', () => ({ getInboxRelays: () => h.inbox }));
vi.mock('$lib/nspam/spamFilter', async () => {
  const { writable } = await import('svelte/store');
  return { judgeReplies: () => {}, nspamHiddenAuthors: writable(new Set()), warmNspam: () => {} };
});
vi.mock('$lib/hellthreadFilterSettings', async () => {
  const { readable } = await import('svelte/store');
  return { hellthreadThreshold: readable(100) };
});
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip04'
}));
vi.mock('$lib/nip17', () => ({ decryptNip04Event: (e: { id: string }) => h.decrypt(e.id) }));

let storage: Map<string, string>;
let subs: { filters: unknown; on: Map<string, (e?: unknown) => void>; stopped: boolean }[];
const ndk = {
  fetchEvents: async () => new Set(),
  subscribe: (filters: unknown) => {
    const sub = { filters, on: new Map(), stopped: false };
    subs.push(sub);
    return {
      on: (name: string, f: () => void) => sub.on.set(name, f),
      stop: () => (sub.stopped = true)
    };
  }
} as never;

const note = (id: string): Notification => ({
  id,
  type: 'reaction',
  fromPubkey: SENDER,
  createdAt: 1000,
  read: false
});
const reaction = (id: string, to: string) => ({
  id,
  kind: 7,
  pubkey: SENDER,
  tags: [['p', to]],
  content: '+',
  created_at: Math.floor(Date.now() / 1000)
});

let store: typeof import('./notificationStore');
const ids = () => get(store.notifications).map((n) => n.id);

beforeEach(async () => {
  vi.resetModules();
  vi.useRealTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  storage = new Map();
  subs = [];
  h.mutes = {};
  h.muteFetch = Promise.resolve();
  h.inbox = Promise.resolve([]);
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k)
  });
  await import('$lib/nostr');
  h.account.set(A);
});

describe('notifications', () => {
  beforeEach(async () => {
    store = await import('./notificationStore');
  });

  it("one account's are not shown to the next, and are there when it comes back", () => {
    store.notifications.addBulk([note('for A')], A);
    store.notifications.markAsRead('for A');
    h.account.set(B);
    expect(ids()).toEqual([]);
    expect(get(store.unreadCount)).toBe(0);
    store.notifications.addBulk([note('for B')], B);
    expect(ids()).toEqual(['for B']);
    h.account.set(A);
    expect(ids()).toEqual(['for A']);
    expect(get(store.notifications)[0].read).toBe(true);
    h.account.set('');
    expect(ids()).toEqual([]);
  });

  it('the old list that mixed accounts is dropped', async () => {
    storage.set('zc_notifications_v7', JSON.stringify([note('whose?')]));
    vi.resetModules();
    await import('$lib/nostr');
    store = await import('./notificationStore');
    h.account.set(A);
    expect(ids()).toEqual([]);
    expect(storage.has('zc_notifications_v7')).toBe(false);
  });

  it('what still arrives for the last account is ignored', async () => {
    await store.subscribeToNotifications(ndk, A);
    const first = subs.at(-1)!;
    h.account.set(B);
    await store.subscribeToNotifications(ndk, B);
    first.on.get('event')!(reaction('late', A));
    first.on.get('eose')!();
    subs.at(-1)!.on.get('event')!(reaction('mine', B));
    subs.at(-1)!.on.get('eose')!();
    expect(ids()).toEqual(['mine']);
    store.unsubscribeFromNotifications();
  });

  it('a slow start for the last account does not take over', async () => {
    let answer: (urls: string[]) => void = () => {};
    h.inbox = new Promise((resolve) => (answer = resolve));
    const slow = store.subscribeToNotifications(ndk, A);
    h.inbox = Promise.resolve([]);
    h.account.set(B);
    await store.subscribeToNotifications(ndk, B);
    answer([]);
    await slow;
    expect(subs).toHaveLength(1);
    expect(JSON.stringify(subs[0].filters)).toContain(B);
    store.unsubscribeFromNotifications();
  });

  it("opening the bell doesn't wait on the last account's check", async () => {
    const a = store.refetchNotifications(ndk, A);
    h.account.set(B);
    const b = store.refetchNotifications(ndk, B);
    await vi.waitFor(() => expect(subs).toHaveLength(2));
    for (const [i, who] of [A, B].entries()) {
      const sub = subs.find((s) => JSON.stringify(s.filters).includes(who))!;
      sub.on.get('event')!(reaction(`r${i}`, who));
      sub.on.get('eose')!();
    }
    expect(await a).toBe(0);
    expect(await b).toBe(1);
    expect(ids()).toEqual(['r1']);
  });
});

describe('messages', () => {
  const message = (id: string) =>
    ({ id, sender: SENDER, content: 'hi', tags: [], created_at: 1, protocol: 'nip04' }) as never;

  it("one account's leave with it, late ones too, and the next one's can load", async () => {
    const dms = await import('./stores/messages');
    await dms.initMessageSubscription(ndk, A);
    dms.addMessage(message('1'), A);
    expect(get(dms.sortedConversations)).toHaveLength(1);

    h.account.set(B);
    expect(get(dms.sortedConversations)).toEqual([]);
    expect(subs.every((s) => s.stopped)).toBe(true);
    dms.addMessage(message('2'), A);
    dms.addMessages([message('3')], A);
    expect(get(dms.sortedConversations)).toEqual([]);

    const before = subs.length;
    await dms.initMessageSubscription(ndk, B);
    expect(subs.length).toBeGreaterThan(before);
    dms.stopMessageSubscription();
  });
});

it("the last account's older messages are not put to the next one's signer", async () => {
  const dms = await import('./stores/messages');
  const asked: string[] = [];
  h.decrypt = async (id: string) => {
    asked.push(id);
    h.account.set(B); // switched while the signer was busy with the first
    return null;
  };
  const older = new Set([{ id: '1' }, { id: '2' }, { id: '3' }]);
  await dms.initMessageSubscription({ ...(ndk as object), fetchEvents: async () => older } as never, A);
  await vi.waitFor(() => expect(asked).toEqual(['1']));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(asked).toEqual(['1']);
  h.decrypt = async () => null;
});

describe('mutes', () => {
  it("the last account's are not used for the next", async () => {
    h.mutes = { [A]: [SENDER] };
    const { muteListStore, mutedPubkeys } = await import('./muteListStore');
    await muteListStore.load();
    expect(get(mutedPubkeys).has(SENDER)).toBe(true);
    h.account.set(B);
    expect(get(mutedPubkeys).size).toBe(0);
    await muteListStore.load();
    expect(get(mutedPubkeys).size).toBe(0);
  });

  it('nor when they arrive late', async () => {
    h.mutes = { [A]: [SENDER] };
    let answer: (v?: unknown) => void = () => {};
    h.muteFetch = new Promise((resolve) => (answer = resolve));
    const { muteListStore, mutedPubkeys } = await import('./muteListStore');
    const slow = muteListStore.load();
    h.muteFetch = Promise.resolve();
    h.account.set(B);
    await muteListStore.load();
    answer();
    await slow;
    expect(get(mutedPubkeys).size).toBe(0);
  });

  it('made on this device stay with the account that made them', async () => {
    const { muteListStore, mutedPubkeys } = await import('./muteListStore');
    const { setDeviceMute } = await import('./deviceMutes');
    h.mutes = {};
    setDeviceMute(A, SENDER, true);
    await muteListStore.load(true);
    expect([...get(mutedPubkeys)]).toEqual([SENDER]);
    const { mutedAuthors } = await import('./mutedAuthors');
    expect([...get(mutedAuthors)]).toEqual([SENDER]);
    h.account.set(B);
    expect(get(mutedAuthors).size).toBe(0);
    await muteListStore.load(true);
    expect(get(mutedPubkeys).size).toBe(0);
    h.account.set(A);
    await muteListStore.load(true);
    expect([...get(mutedPubkeys)]).toEqual([SENDER]);
  });

  it('from the list every account used to share go to the one signed in', async () => {
    const { muteListStore, mutedPubkeys } = await import('./muteListStore');
    h.mutes = {};
    storage.set('mutedUsers', JSON.stringify([SENDER]));
    await muteListStore.load(true);
    expect([...get(mutedPubkeys)]).toEqual([SENDER]);
    h.account.set(B);
    await muteListStore.load(true);
    expect(get(mutedPubkeys).size).toBe(0);
  });
});
