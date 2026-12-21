/**
 * Grocery changes kept in this browser until a relay has them (#1171): real NDK,
 * store and service against small relays in memory. Only the network, sign-in, the
 * relay list, encryption and the browser's storage are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const h = vi.hoisted(() => ({
  keptTabs: [] as { written(): Promise<void> }[],
  writeRelays: [] as string[],
  /** How often the signer was asked to approve a save, and what happens each time. */
  asks: 0,
  onAsk: (async () => {}) as (ask: number) => Promise<void>,
  /** The signer can't unlock any text that has this in it. */
  locked: '',
  /** Resolves once the stored sign-in is back. */
  restored: Promise.resolve(),
  /** A passkey session that isn't unlocked: the account is known, but not signed in. */
  passkeyLocked: false,
  onAuth: new Set<() => void>()
}));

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
  encrypt: async (_to: string, text: string) => {
    await h.onAsk(++h.asks);
    return { ciphertext: text };
  },
  decrypt: async (_from: string, text: string) => {
    if (h.locked && text.includes(h.locked)) throw new Error('denied');
    return text;
  }
}));
/** Every tab's kept copies, so a test can wait until they're written. */
vi.mock('$lib/keptChanges', async (original: () => Promise<typeof import('$lib/keptChanges')>) => {
  const real = await original();
  const createKeptTab: typeof real.createKeptTab = (...args) => {
    const tab = real.createKeptTab(...args);
    h.keptTabs.push(tab);
    return tab;
  };
  return { ...real, createKeptTab };
});
vi.mock('$lib/extensionRestore', () => ({ whenExtensionRestored: async () => {} }));
vi.mock('$lib/signerConnected', () => ({ isSignerConnected: () => !h.passkeyLocked }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) }),
  whenAuthManagerCreated: async () => {
    const { get } = await import('svelte/store');
    const { userPublickey } = await import('$lib/nostr');
    return {
      whenRestored: () => h.restored,
      getState: () => ({ isAuthenticated: !h.passkeyLocked, publicKey: get(userPublickey) }),
      subscribe: (listener: () => void) => {
        h.onAuth.add(listener);
        return () => h.onAuth.delete(listener);
      }
    };
  }
}));

import { askAgain } from '$lib/askAgain';
import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { createKeptTab, deleteKept } from '$lib/keptChanges';
import { parseKeptList, type KeptList } from '$lib/grocery/keptList';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { TestRelay, type StoredEvent } from '../../test/testRelay';
import { groceryStore } from './groceryStore';

type Store = typeof groceryStore;
const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

// So a save doesn't wait half a second for other tabs. Those messages: twoTabs.test.ts.
Reflect.deleteProperty(globalThis, 'BroadcastChannel');

const T0 = 1_760_000_000;
const alice = generateSecretKey();
const bob = generateSecretKey();
const A = getPublicKey(alice);
const B = getPublicKey(bob);

const relays: TestRelay[] = [];
let client: NDK;
const signerOf = (secret: Uint8Array) =>
  new NDKPrivateKeySigner(Buffer.from(secret).toString('hex'));

/** `Milk ✓` is ticked, `Milk 2` is two of them. */
function item(text: string) {
  const [, name, quantity = '', tick] = /^(\w+)(?: (\d+))?( ✓)?$/.exec(text)!;
  return {
    ...{ id: name, name, quantity, category: 'other', checked: !!tick, addedAt: 1 },
    origin: 'manual'
  };
}
const textOf = (i: { name: string; quantity: string; checked: boolean }) =>
  `${i.name}${i.quantity && ` ${i.quantity}`}${i.checked ? ' ✓' : ''}`;
function saved(at: number, items: string[], id = 'shop', secret = alice): StoredEvent {
  const body = { id, title: id, items: items.map(item), recipeLinks: [], createdAt: T0 };
  const content = JSON.stringify({ ...body, updatedAt: at });
  return finalizeEvent(
    { kind: 30078, created_at: at, tags: [['d', `grocery-${id}`]], content },
    secret
  );
}
const deletion = (at: number, id = 'shop') =>
  finalizeEvent(
    { kind: 5, created_at: at, tags: [['a', `30078:${A}:grocery-${id}`]], content: '' },
    alice
  );
/** What a relay has now, as it decides that. */
function held(relay: TestRelay, id = 'shop') {
  const found = relay.events
    .filter((e) => e.kind === 30078 && e.tags.some((t) => t[1] === `grocery-${id}`))
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))[0];
  return found && JSON.parse(found.content).items.map(textOf);
}
const everSent = (relay: TestRelay, text: string) =>
  relay.events.some((e) => e.content.includes(text));
const listIn = (store: Store, id = 'shop') => get(store).lists.find((l) => l.id === id);
const shown = (id = 'shop', store: Store = groceryStore) => listIn(store, id)?.items.map(textOf);
const why = (id = 'shop') => get(groceryStore.notices)[id]?.why;
const add = (name: string, id = 'shop', store: Store = groceryStore) =>
  store.addItem(id, name, '', 'other');
const itemId = (name: string, id = 'shop') =>
  listIn(groceryStore, id)!.items.find((i) => i.name === name)!.id;
const retry = (store: Store = groceryStore, id = 'shop') => store.retrySave(id, askAgain());
/** Later than every date before it: the service dates a save after all it has seen, also in earlier tests. */
let ahead = 0;
const later = () => Math.floor(Date.now() / 1000) + (ahead += 3600);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const storage = fakeKeptStorage();
const signedInAs = { pubkey: '' };
const copies = () => storage.rows('copies').length;
/** Copies are written after the change that makes them, one at a time. */
const written = () =>
  Promise.all(h.keptTabs.map((tab: { written(): Promise<void> }) => tab.written()));
const kept = (count = 1) =>
  vi.waitFor(async () => {
    await written();
    expect(copies()).toBe(count);
  });
const gone = () => kept(0);
const settled = () =>
  vi.waitFor(() =>
    expect([get(groceryStore.saveStatus).saving, get(groceryStore).saving]).toEqual([[], false])
  );
const left = () => groceryStore.unsent();
const NOTHING = { unsaved: false, unopened: 0 };

/** What is kept of the list from now on, before it's encrypted. */
function watchKept() {
  const made = vi.spyOn(JSON, 'stringify');
  return (): KeptList =>
    (made.mock.results as { value: unknown }[])
      .map((r): string => String(r.value))
      .filter((text) => text.startsWith('{"name":"shop"'))
      .map((text) => JSON.parse(text).value)
      .at(-1)!;
}

async function signIn(): Promise<TestRelay> {
  const relay = new TestRelay();
  relays.push(relay);
  h.writeRelays = [relay.url];
  client = new NDK({ explicitRelayUrls: h.writeRelays, signer: signerOf(alice) });
  void client.connect();
  await vi.waitFor(() => expect(client.pool.connectedRelays().length).toBe(1));
  setNdk(client);
  setPubkey(A);
  return relay;
}
async function start(items = ['Milk', 'Rice']) {
  const relay = await signIn();
  relay.events = [saved(T0, items)];
  await groceryStore.load();
  return relay;
}
/** The page closes, with everything in memory lost, and the lists are opened again. */
async function comeBack() {
  await written();
  expect(copies()).toBeGreaterThan(0);
  groceryStore.clear();
  storage.stopSaving();
  await groceryStore.load();
}
/** Tabs a test opened. One left open would take, and send, what the next tests keep. */
const opened: Store[] = [];
/** Another tab, or a new visit, with its own copy of every module. Nothing is loaded yet. */
async function newPage(): Promise<Store> {
  vi.resetModules();
  const second = (await import('./groceryStore')).groceryStore;
  const nostr = await import('$lib/nostr');
  (nostr.ndk as any).set(client);
  (nostr.userPublickey as any).set(A);
  opened.push(second);
  return second;
}
async function secondTab(): Promise<Store> {
  const second = await newPage();
  await second.load();
  return second;
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  Object.assign(h, { asks: 0, onAsk: async () => {}, locked: '', passkeyLocked: false });
  h.restored = Promise.resolve();
  h.onAuth.clear();
  vi.stubGlobal('indexedDB', storage.indexedDB);
  vi.stubGlobal('navigator', { locks: storage.locks });
  vi.stubGlobal('localStorage', { getItem: () => signedInAs.pubkey });
  storage.empty();
  h.keptTabs.length = 0;
  Object.assign(storage.state, { full: false, blocked: false });
  signedInAs.pubkey = A;
});
afterEach(async () => {
  vi.useRealTimers();
  for (const store of [groceryStore, ...opened.splice(0)]) {
    store.destroy();
    store.clear();
  }
  setPubkey('');
  await written();
  for (const relay of client?.pool.relays.values() ?? []) relay.disconnect();
  relays.splice(0).forEach((r) => r.close());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the next visit', () => {
  it('closed before it was sent: back, saving, and sent once', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    groceryStore.clear();
    await groceryStore.putBackKept();
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
    expect(get(groceryStore.saveStatus).saving).toEqual(['shop']);
    // The other lists still have to be loaded.
    expect(get(groceryStore).initialized).toBe(false);
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    await gone();
    groceryStore.clear();
    await groceryStore.load();
    await settled();
    expect(relay.events).toHaveLength(2);
  });

  it('is kept as it is after the edit, not before it', async () => {
    await start();
    add('Tea');
    groceryStore.toggleItem('shop', 'Milk');
    await kept();
    groceryStore.clear();
    await groceryStore.putBackKept();
    expect(shown()).toEqual(['Milk ✓', 'Rice', 'Tea']);
  });

  it('keeps nothing that a relay has, and keeps what none has', async () => {
    const relay = await start();
    expect(copies()).toBe(0);
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveNow();
    expect(why()).toBe('unconfirmed');
    await kept();
    relay.refuses = false;
    await retry();
    expect(why()).toBeUndefined();
    await gone();
  });

  it('a save a relay has is not kept again with the next change', async () => {
    const relay = await start();
    add('Tea');
    await groceryStore.saveNow();
    await gone();
    const lastKept = watchKept();
    relay.refuses = true;
    add('Oil');
    await groceryStore.saveNow();
    await kept();
    // Only the save that failed.
    expect(lastKept().sent.map((s) => s.list.items.length)).toEqual([4]);
  });

  it('nor is one that something newer has replaced', async () => {
    const relay = await start();
    const lastKept = watchKept();
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveNow();
    relay.events.push(saved(later(), ['Milk', 'Rice', 'Eggs']));
    await retry();
    await kept();
    expect(lastKept().sent.map((s) => s.list.items.map((i) => i.name))).toEqual([
      ['Milk', 'Rice', 'Eggs', 'Tea']
    ]);
  });

  it('a list saved while they load again stays, though the load missed it', async () => {
    const relay = await start();
    relay.refuses = true;
    const { id } = await groceryStore.addList('Party');
    relay.refuses = false;
    const handle = relay.handle.bind(relay);
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      relay.slow = message[0] === 'REQ' && !message[2]['#d'] ? 300 : 0;
      handle(socket, message);
    });
    const loading = groceryStore.load();
    await wait(50);
    await retry(groceryStore, id);
    expect([held(relay, id), get(groceryStore).loading]).toEqual([[], true]);
    await loading;
    expect(listIn(groceryStore, id)?.title).toBe('Party');
  });

  it('may have been sent just before the page closed: what relays have stays', async () => {
    const relay = await signIn();
    const closed = createKeptTab(A, 'grocery', parseKeptList);
    const list = JSON.parse(saved(T0, ['Milk']).content);
    closed.keep('shop', () => ({
      ...{ list, base: null, have: { at: 0, id: '' }, sent: [], signed: null }
    }));
    await closed.end();
    relay.events = [saved(T0, ['Eggs'])];
    await groceryStore.putBackKept();
    await settled();
    expect(held(relay)?.sort()).toEqual(['Eggs', 'Milk']);
  });

  it('a new list that no relay has comes back, with everything on it', async () => {
    const relay = await start();
    relay.refuses = true;
    const list = await groceryStore.addList('Party');
    add('Tea', list.id);
    relay.refuses = false;
    await kept();
    await comeBack();
    await settled();
    expect(
      get(groceryStore)
        .lists.map((l) => l.title)
        .sort()
    ).toEqual(['Party', 'shop']);
    expect(held(relay, list.id)).toEqual(['Tea']);
    await gone();
  });

  it('a list saved while the others load stays, though the load missed it', async () => {
    const relay = await start();
    relay.refuses = true;
    const list = await groceryStore.addList('Party');
    await kept();
    groceryStore.clear();
    relay.refuses = false;
    // The answer to the load is from before the save, and arrives after it.
    const handle = relay.handle.bind(relay);
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      relay.slow = message[0] === 'REQ' && !message[2]['#d'] ? 300 : 0;
      handle(socket, message);
    });
    const loading = groceryStore.load();
    await vi.waitFor(() => expect(held(relay, list.id)).toEqual([]));
    await settled();
    expect(get(groceryStore).loading).toBe(true);
    await loading;
    expect(listIn(groceryStore, list.id)?.title).toBe('Party');
  });

  it('newer changes somewhere else: both are kept', async () => {
    const relay = await start();
    add('Tea');
    groceryStore.toggleItem('shop', 'Milk');
    groceryStore.removeItem('shop', 'Rice');
    await kept();
    relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
    await comeBack();
    await settled();
    expect(held(relay)).toEqual(['Milk ✓', 'Eggs', 'Tea']);
  });

  it('deleted somewhere else: the cook chooses, on any later visit', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    relay.events.push(deletion(T0 + 10));
    for (let visit = 0; visit < 2; visit++) {
      await comeBack();
      await settled();
      expect(why()).toBe('deleted');
      expect([relay.events.length, h.asks, copies()]).toEqual([2, 0, 1]);
    }
    await groceryStore.keepDeleted('shop', askAgain());
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await gone();
  });

  it('deleted somewhere else, and removed here: the copy goes too', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    relay.events = [deletion(T0 + 10)];
    await comeBack();
    await settled();
    groceryStore.removeDeleted('shop');
    await gone();
    expect(relay.events).toHaveLength(1);
  });

  it('a newer version that cannot be unlocked: nothing is saved over it, and it stays kept', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    relay.events.push(saved(T0 + 10, ['Secret']));
    h.locked = 'Secret';
    await comeBack();
    await settled();
    expect([why(), relay.events.length, copies()]).toEqual(['locked', 2, 1]);
  });

  it('it had already reached a relay: nothing is sent, and the copy goes', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    await comeBack();
    await settled();
    await gone();
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('that one, and deleting it then: it is not "changed somewhere else"', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    await comeBack();
    await settled();
    expect(await groceryStore.deleteLists(['shop'])).toEqual({ deleted: true });
    expect(relay.events.at(-1)).toMatchObject({ kind: 5, created_at: relay.events[1].created_at });
  });

  it('deleting it before relays could be checked: that save is known as our own', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    await kept();
    relay.quiet = false;
    groceryStore.clear();
    storage.stopSaving();
    // Reading relays for the check doesn't work yet.
    const handle = relay.handle.bind(relay);
    const reads = vi.spyOn(relay, 'handle').mockImplementation(() => {});
    const page = await newPage();
    await page.putBackKept();
    await vi.waitFor(() => expect(get(page.notices).shop?.why).toBe('unconfirmed'), 15000);
    reads.mockImplementation(handle);
    expect(await page.deleteLists(['shop'])).toEqual({ deleted: true });
    page.clear();
  }, 20000);

  it('kept after it was deleted somewhere else: signed again, with a later date', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveNow();
    const deleted = deletion(later());
    relay.events.push(deleted);
    await retry();
    expect(why()).toBe('deleted');
    relay.refuses = false;
    await groceryStore.keepDeleted('shop', askAgain());
    expect(relay.events.at(-1)!.created_at).toBeGreaterThan(deleted.created_at);
    expect(h.asks).toBe(2);
  });

  it('Try again after 10 minutes signs it again: a relay may not want one that old', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveNow();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await retry();
    expect(h.asks).toBe(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    relay.refuses = false;
    await retry();
    expect([h.asks, held(relay)]).toEqual([2, ['Milk', 'Rice', 'Tea']]);
  });

  it('already signed, and nothing newer: that signature is used', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveNow();
    relay.refuses = false;
    await comeBack();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect(h.asks).toBe(1);
    await gone();
  });

  it('changed again after a save no relay confirmed: the last change wins', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    groceryStore.removeItem('shop', itemId('Tea'));
    add('Oil');
    relay.quiet = false;
    await wait(20);
    await comeBack();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Oil']);
  });

  it('a declined signer is not asked again until Try again', async () => {
    const relay = await start();
    add('Tea');
    h.onAsk = async () => Promise.reject(new Error('declined'));
    await comeBack();
    await settled();
    expect([why(), h.asks, copies()]).toEqual(['refused', 1, 1]);
    h.onAsk = async () => {};
    await groceryStore.load();
    await groceryStore.putBackKept();
    await wait(2100);
    expect(h.asks).toBe(1);
    await retry();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('nothing kept: the lists load without waiting for the session', async () => {
    h.restored = new Promise(() => {});
    await start();
    expect(shown()).toEqual(['Milk', 'Rice']);
  });

  it('storage that is full or blocked changes nothing else', async () => {
    for (const problem of ['full', 'blocked'] as const) {
      storage.state[problem] = true;
      const relay = await start();
      add('Tea');
      await groceryStore.saveNow();
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
      // What can't be read may hold changes, so signing out asks about it.
      expect(await left()).toEqual({ unsaved: false, unopened: problem === 'blocked' ? 1 : 0 });
      storage.state[problem] = false;
      groceryStore.clear();
    }
  });
});

describe('a locked passkey session', () => {
  it('shows and sends nothing until it is unlocked, then sends it by itself, once', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    groceryStore.clear();
    h.passkeyLocked = true;
    h.locked = 'Milk';
    const opened = vi.spyOn(crypto.subtle, 'decrypt');
    await groceryStore.load();
    await groceryStore.saveEverything();
    expect(shown()).toBeUndefined();
    expect(opened).not.toHaveBeenCalled();
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);

    h.passkeyLocked = false;
    h.locked = '';
    [...h.onAuth].forEach((listener) => listener());
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice', 'Tea']));
    // It was locked, and isn't any more.
    expect(get(groceryStore).locked).toEqual([]);
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect([h.asks, h.onAuth.size]).toEqual([1, 0]);
    await gone();
  });
});

it('another account never sees, sends or is asked about them, and they wait for the first', async () => {
  const relay = await start();
  groceryStore.init();
  add('Tea');
  await kept();
  client.signer = signerOf(bob);
  signedInAs.pubkey = B;
  setPubkey(B);
  await groceryStore.load();
  expect(shown()).toBeUndefined();
  expect(await left()).toEqual(NOTHING);
  await groceryStore.saveEverything();
  expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);
  // Signing the second account out leaves the first one's.
  signedInAs.pubkey = '';
  await deleteKept(B);
  expect(copies()).toBe(1);
  client.signer = signerOf(alice);
  signedInAs.pubkey = A;
  setPubkey(A);
  await groceryStore.load();
  await settled();
  expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
  await gone();
});

describe('saving by itself', () => {
  /** With fake timers. */
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds * 2; i++) {
      await vi.advanceTimersByTimeAsync(500);
      for (let turn = 0; turn < 12; turn++) await new Promise((r) => setImmediate(r));
    }
  };

  it('not after the signer declined', async () => {
    await start();
    h.onAsk = async () => Promise.reject(new Error('declined'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    add('Tea');
    await run(30);
    expect([h.asks, why()]).toEqual([1, 'refused']);
  });

  it('starts when the tab is hidden or closed, or the browser asks about leaving', async () => {
    for (const how of ['hidden', 'pagehide', 'beforeunload'] as const) {
      const page = new EventTarget();
      const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
      vi.stubGlobal('window', page);
      vi.stubGlobal('document', doc);
      groceryStore.init();
      const relay = await start();
      relay.events.push(saved(T0, ['Soap'], 'other'));
      await groceryStore.load();
      add('Tea');
      add('Bleach', 'other');
      if (how === 'hidden') {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new Event('visibilitychange'));
      } else page.dispatchEvent(new Event(how, { cancelable: true }));
      // Well before the 2 seconds it waits for more edits.
      await vi.waitFor(() => expect(held(relay)).toContain('Tea'), 500);
      await vi.waitFor(() => expect(held(relay, 'other')).toContain('Bleach'), 500);
      await settled();
      groceryStore.destroy();
      groceryStore.clear();
    }
  });

  it('tries again after 5, 15, 30, 60 and 120 seconds, and asks the signer once', async () => {
    const relay = await start();
    relay.refuses = true;
    const tries: number[] = [];
    const handle = relay.handle.bind(relay);
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      if (message[0] === 'EVENT') tries.push(Date.now());
      handle(socket, message);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    add('Tea');
    await run(400);
    const waits = tries.slice(1).map((at, i) => Math.round((at - tries[i]) / 5000) * 5);
    expect(waits).toEqual([5, 15, 30, 60, 120]);
    expect(h.asks).toBe(1);
    expect(get(groceryStore.saveStatus).failed).toEqual(['shop']);
  }, 20000);

  it('the status: saving, not saved, saved', async () => {
    const relay = await start();
    const status = () => get(groceryStore.saveStatus);
    relay.refuses = true;
    add('Tea');
    expect(status()).toEqual({ saving: ['shop'], failed: [], saved: null });
    await groceryStore.saveNow();
    expect(status()).toEqual({ saving: [], failed: ['shop'], saved: null });
    relay.refuses = false;
    const saving = retry();
    expect(status().saving).toEqual(['shop']);
    await saving;
    expect(status()).toEqual({ saving: [], failed: [], saved: 'shop' });
  });

  it('an item kept because it changed somewhere else is not a failure', async () => {
    const relay = await start();
    groceryStore.removeItem('shop', 'Rice');
    relay.events.push(saved(T0 + 9, ['Milk', 'Rice 3']));
    await groceryStore.saveNow();
    expect(get(groceryStore.notices).shop).toEqual({ kept: ['Rice'] });
    expect(get(groceryStore.saveStatus).failed).toEqual([]);
    await gone();
  });
});

describe('Dinner changes saves the list while it has an edit', () => {
  /** Dinner changes has saved `items`, and puts that on screen here. */
  function dinner(relay: TestRelay, items: string[], at: number) {
    const event = saved(at, items);
    relay.events.push(event);
    groceryStore.adopt(JSON.parse(event.content), at);
  }
  const unsavedEdit = () => groceryStore.hasUnsavedEdit('shop');

  it('the edit goes on top of it', async () => {
    const relay = await start();
    add('Tea');
    dinner(relay, ['Milk', 'Cod'], T0 + 50);
    expect(shown()).toEqual(['Milk', 'Cod', 'Tea']);
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Cod', 'Tea']);
  });

  for (const [which, at] of [
    ['newer', later],
    ['older', () => T0 + 50]
  ] as const) {
    it(`while the edit is being sent, with a date ${which} than the edit’s`, async () => {
      const relay = await start();
      relay.quiet = true;
      add('Tea');
      const saving = groceryStore.saveNow();
      await vi.waitFor(() => expect(relay.events).toHaveLength(2));
      relay.quiet = false;
      // The relay still has to answer about the edit.
      dinner(relay, ['Milk', 'Rice', 'Cod'], at());
      expect(relay.events[2].created_at > relay.events[1].created_at).toBe(which === 'newer');
      expect(shown()).toEqual(['Milk', 'Rice', 'Cod', 'Tea']);
      expect(unsavedEdit()).toBe(true);
      for (const socket of relay.sockets) socket.reply(['OK', relay.events[1].id, true, '']);
      await saving;
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Cod', 'Tea']);
      expect([shown(), unsavedEdit()]).toEqual([['Milk', 'Rice', 'Cod', 'Tea'], false]);
      await gone();
    });

    it(`while relays are asked for newer ones, with a date ${which} than the edit’s`, async () => {
      const relay = await start();
      relay.slow = 100;
      add('Tea');
      const saving = groceryStore.saveNow();
      await wait(30);
      dinner(relay, ['Milk', 'Rice', 'Cod'], at());
      await saving;
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Cod', 'Tea']);
      // Dinner changes' own save, and one with both.
      expect([relay.events.length, h.asks]).toEqual([3, 1]);
      await gone();
    });
  }

  it('while relays answer with one from before it: the signer is asked once', async () => {
    const relay = await start();
    relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
    relay.slow = 100;
    add('Tea');
    const saving = groceryStore.saveNow();
    await wait(50);
    dinner(relay, ['Milk', 'Rice', 'Eggs', 'Cod'], later());
    await saving;
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Eggs', 'Cod', 'Tea']);
    expect(h.asks).toBe(1);
  });

  it('while the signer is asked: signed again, and nothing without it is sent', async () => {
    const relay = await start();
    h.onAsk = async (ask: number) => {
      if (ask === 1) dinner(relay, ['Milk', 'Rice', 'Cod'], later());
    };
    add('Tea');
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Cod', 'Tea']);
    expect([relay.events.length, h.asks]).toEqual([3, 2]);
    await gone();
  });

  it('while the edit is being sent, and the page closes: it is still kept', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    dinner(relay, ['Milk', 'Rice', 'Cod'], later());
    relay.quiet = false;
    await wait(20);
    await comeBack();
    await settled();
    expect(held(relay)?.sort()).toEqual(['Cod', 'Milk', 'Rice', 'Tea']);
  });

  it('it is older than what is saved here: what is here stays, and the edit is saved', async () => {
    const relay = await start();
    add('Tea');
    await groceryStore.saveNow();
    dinner(relay, ['Milk', 'Rice', 'Cod'], T0 + 50);
    expect([shown(), unsavedEdit()]).toEqual([['Milk', 'Rice', 'Tea'], false]);
    add('Oil');
    dinner(relay, ['Milk', 'Rice', 'Cod'], T0 + 50);
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea', 'Oil']);
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea', 'Oil']);
  });
});

describe('a load finds another device’s version while an edit is being sent (#1212)', () => {
  /** A load that started before the edit. Its answer comes when the test says so. */
  async function slowLoad(relay: TestRelay) {
    const handle = relay.handle.bind(relay);
    let answer: (() => void) | undefined;
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      // Not NDK's own requests for the account's settings.
      const isLoad = message[0] === 'REQ' && message[2].kinds?.includes(30078);
      if (isLoad && !answer) answer = () => handle(socket, message);
      else handle(socket, message);
    });
    const loading = groceryStore.load();
    await vi.waitFor(() => expect(answer).toBeDefined());
    return async () => {
      answer!();
      await loading;
    };
  }

  /** The load's answer comes after the relay has the edit, and before it says so. */
  async function foundWhileSending(edit: () => void, found: StoredEvent) {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    edit();
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, found);
    await answerLoad();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    return relay;
  }
  const unsaved = () => groceryStore.hasUnsavedEdit('shop');

  for (const [which, at] of [
    ['newer', later],
    ['older', () => T0 + 10]
  ] as const) {
    const isOlder = which === 'older';
    for (const [what, edit, theirs, all, asks] of [
      [
        'another item',
        () => add('Tea'),
        ['Milk', 'Rice', 'Eggs'],
        ['Milk', 'Rice', 'Eggs', 'Tea'],
        2
      ],
      ['a tick, and an item taken off', () => add('Tea'), ['Milk ✓'], ['Milk ✓', 'Tea'], 2],
      [
        'the same removal, and another item',
        () => groceryStore.removeItem('shop', 'Rice'),
        ['Milk', 'Eggs'],
        ['Milk', 'Eggs'],
        isOlder ? 2 : 1
      ],
      [
        'the same tick, and another item',
        () => groceryStore.toggleItem('shop', 'Milk'),
        ['Milk ✓', 'Rice', 'Eggs'],
        ['Milk ✓', 'Rice', 'Eggs'],
        isOlder ? 2 : 1
      ],
      ['nothing new', () => add('Tea'), ['Milk', 'Rice'], ['Milk', 'Rice', 'Tea'], isOlder ? 1 : 2]
    ] as const) {
      it(`${what}, with a date ${which} than the edit’s`, async () => {
        const relay = await foundWhileSending(edit, saved(at(), [...theirs]));
        expect([held(relay), shown(), unsaved()]).toEqual([all, all, false]);
        expect(h.asks).toBe(asks);
        expect(why()).toBeUndefined();
        await gone();
      });
    }
  }

  it('an item removed here and changed there stays, and is named', async () => {
    const relay = await foundWhileSending(
      () => groceryStore.removeItem('shop', 'Rice'),
      saved(T0 + 10, ['Milk', 'Rice 2'])
    );
    expect([held(relay), shown()]).toEqual([
      ['Milk', 'Rice 2'],
      ['Milk', 'Rice 2']
    ]);
    expect(get(groceryStore.notices).shop?.kept).toEqual(['Rice']);
  });

  it('a newer one that cannot be unlocked: the edit is not called saved', async () => {
    h.locked = 'Secret';
    await foundWhileSending(() => add('Tea'), saved(later(), ['Secret']));
    expect([why(), unsaved(), shown()]).toEqual(['locked', true, ['Milk', 'Rice', 'Tea']]);
    await kept();
  });

  it('an older one that cannot be unlocked: the edit is saved', async () => {
    h.locked = 'Secret';
    const relay = await foundWhileSending(() => add('Tea'), saved(T0 + 10, ['Secret']));
    expect([why(), unsaved(), held(relay)]).toEqual([undefined, false, ['Milk', 'Rice', 'Tea']]);
  });

  it('the signer declines the second save: the other device’s item stays here, unsaved', async () => {
    h.onAsk = async (ask: number) => {
      if (ask > 1) throw new Error('denied');
    };
    const relay = await foundWhileSending(
      () => add('Tea'),
      saved(T0 + 10, ['Milk', 'Rice', 'Eggs'])
    );
    const all = ['Milk', 'Rice', 'Eggs', 'Tea'];
    expect([why(), unsaved(), shown()]).toEqual(['refused', true, all]);
    await kept();
    h.onAsk = async () => {};
    await comeBack();
    await settled();
    expect([held(relay), shown()]).toEqual([all, all]);
    await gone();
  });

  it('the save finds the same one itself: the signer is asked once for it', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
      await answerLoad();
    };
    add('Tea');
    await groceryStore.saveNow();
    const all = ['Milk', 'Rice', 'Eggs', 'Tea'];
    expect([held(relay), shown(), relay.events.length, h.asks]).toEqual([all, all, 3, 2]);
  });

  it('the save finds an even newer one: nothing in that is taken off', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
      await answerLoad();
      relay.events.push(saved(T0 + 20, ['Milk', 'Rice', 'Eggs', 'Oil']));
    };
    add('Tea');
    await groceryStore.saveNow();
    const all = ['Milk', 'Rice', 'Eggs', 'Oil', 'Tea'];
    expect([held(relay), shown(), h.asks]).toEqual([all, all, 2]);
  });

  it('two loads answer, the second with an older one: the first is still combined', async () => {
    const relay = await start();
    const answers = [await slowLoad(relay), await slowLoad(relay)];
    relay.quiet = true;
    add('Tea');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, saved(T0 + 20, ['Milk', 'Rice', 'Eggs']));
    await answers[0]();
    relay.events.splice(1, 1, saved(T0 + 10, ['Milk', 'Rice']));
    await answers[1]();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
  });

  it('two loads answer, the second with the edit itself: the first is still combined', async () => {
    const relay = await start();
    const answers = [await slowLoad(relay), await slowLoad(relay)];
    relay.quiet = true;
    add('Tea');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, saved(T0 + 20, ['Milk', 'Rice', 'Eggs']));
    await answers[0]();
    relay.events.push(sent);
    await answers[1]();
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
    expect(h.asks).toBe(2);
  });

  it('the load only finds the edit itself: the signer is not asked again', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    add('Tea');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    await answerLoad();
    for (const socket of relay.sockets) socket.reply(['OK', relay.events[1].id, true, '']);
    await saving;
    expect([unsaved(), relay.events.length, h.asks]).toEqual([false, 2, 1]);
  });

  it('the page closes before both are saved: the other device’s item is kept too', async () => {
    h.onAsk = async (ask: number) => {
      // The second save never gets past the signer.
      if (ask > 1) await new Promise(() => {});
    };
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
    await answerLoad();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await vi.waitFor(() => expect(h.asks).toBe(2));
    h.onAsk = async () => {};
    await comeBack();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
  });

  it('for another list: only that one is combined and saved again', async () => {
    const relay = await start();
    relay.events.push(saved(T0, ['Cake'], 'party'));
    await groceryStore.load();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    add('Tea');
    add('Plates', 'party');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(4));
    relay.quiet = false;
    const sent = relay.events.splice(2, 2, saved(T0 + 10, ['Cake', 'Juice'], 'party'));
    await answerLoad();
    relay.events.push(...sent);
    for (const { id } of sent) {
      for (const socket of relay.sockets) socket.reply(['OK', id, true, '']);
    }
    await saving;
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect(held(relay, 'party')).toEqual(['Cake', 'Juice', 'Plates']);
    expect(h.asks).toBe(3);
  });
});

describe('two tabs', () => {
  it('both changed a list, and both closed: both changes are sent', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Tea');
    add('Oil', 'shop', second);
    await kept(2);
    second.clear();
    await comeBack();
    await vi.waitFor(() => expect(held(relay)?.sort()).toEqual(['Milk', 'Oil', 'Rice', 'Tea']));
    await gone();
  });

  it('one still open keeps its own, and they come here when it closes', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    add('Oil', 'shop', second);
    await second.saveNow();
    await kept();
    groceryStore.clear();
    await groceryStore.load();
    expect(shown()).toEqual(['Milk', 'Rice']);
    relay.refuses = false;
    // This tab has saved something newer by then: the other's change goes on top.
    add('Tea');
    await groceryStore.saveNow();
    relay.slow = 200;
    second.clear();
    // Right away, before relays have answered.
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice', 'Tea', 'Oil']), 150);
    relay.slow = 0;
    await vi.waitFor(() => expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea', 'Oil']));
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea', 'Oil']);
    await gone();
  });
});

describe('signing out', () => {
  it('knows about changes from an earlier visit without showing them, or asking anyone', async () => {
    await start();
    add('Tea');
    await kept();
    groceryStore.clear();
    expect(await left()).toEqual({ unsaved: true, unopened: 0 });
    expect([shown(), h.asks]).toEqual([undefined, 0]);
  });

  it('saves them all, other tabs’ too, a new list included', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    const party = await second.addList('Party');
    relay.refuses = false;
    add('Oil', 'shop', second);
    add('Tea');
    await kept(3);
    await groceryStore.saveEverything();
    expect(held(relay)?.sort()).toEqual(['Milk', 'Oil', 'Rice', 'Tea']);
    expect(held(relay, party.id)).toEqual([]);
    await vi.waitFor(async () => expect(await left()).toEqual(NOTHING));
    second.clear();
  });

  it('resolves with the change still unsaved when relays refuse, or the cook has to choose', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await groceryStore.saveEverything();
    expect((await left()).unsaved).toBe(true);
    relay.refuses = false;
    relay.events.push(deletion(later()));
    await groceryStore.saveEverything();
    expect(why()).toBe('deleted');
    expect((await left()).unsaved).toBe(true);
  });

  /** A change in another open tab that relays refuse, also when tried from this one. */
  async function borrowedInVain(change: (second: Store) => unknown) {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    await change(second);
    await second.saveNow();
    await kept();
    groceryStore.clear();
    await groceryStore.load();
    await groceryStore.saveEverything();
    expect((await left()).unsaved).toBe(true);
    // Never a copy of this tab's as well: it would bring the change back later.
    expect(copies()).toBe(1);
    relay.refuses = false;
    return { relay, second };
  }

  it('another open tab’s change is never kept twice', async () => {
    await start();
    const second = await secondTab();
    add('Oil', 'shop', second);
    await kept();
    let during = 0;
    h.onAsk = async () => {
      await wait(30);
      during = copies();
    };
    await groceryStore.saveEverything();
    expect(during).toBe(1);
    second.clear();
  });

  it('nor sent later, when this tab’s own change to the list was first and failed', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    add('Tea');
    add('Oil', 'shop', second);
    await kept(2);
    await groceryStore.saveEverything();
    relay.refuses = false;
    await retry();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await kept(1);
    second.clear();
  });

  it('it reached a relay after all, then the list is deleted here: "changed somewhere else"', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    add('Oil', 'shop', second);
    await second.saveNow();
    await kept();
    Object.assign(relay, { refuses: false, quiet: true });
    await groceryStore.saveEverything();
    relay.quiet = false;
    expect([shown(), held(relay)]).toEqual([
      ['Milk', 'Rice'],
      ['Milk', 'Rice', 'Oil']
    ]);
    expect((await groceryStore.deleteLists(['shop'])).deleted).toBe(false);
    second.clear();
  }, 20000);

  it('another open tab’s change that could not be saved is left to that tab', async () => {
    const { relay, second } = await borrowedInVain((tab) => add('Oil', 'shop', tab));
    expect([shown(), why(), groceryStore.hasUnsavedEdit('shop')]).toEqual([
      ['Milk', 'Rice'],
      undefined,
      false
    ]);
    await retry(second);
    second.removeItem('shop', listIn(second)!.items[2].id);
    await second.saveNow();
    add('Tea');
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    second.clear();
  });

  it('its new list that could not be saved is not left on screen here', async () => {
    const { relay, second } = await borrowedInVain((tab) => tab.addList('Party'));
    expect(get(groceryStore).lists.map((l) => l.id)).toEqual(['shop']);
    const { id } = get(second).lists.find((l) => l.title === 'Party')!;
    await retry(second, id);
    expect(held(relay, id)).toEqual([]);
    await gone();
    second.clear();
  });

  it('an edit made here while another tab’s change is being saved stays', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', 'shop', second);
    await kept();
    relay.refuses = true;
    h.onAsk = async (ask: number) => {
      if (ask === 1) add('Tea');
    };
    await groceryStore.saveEverything();
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
    // Both are kept: the edit by this tab, the other by its own.
    await kept(2);
    relay.refuses = false;
    await retry();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await kept(1);
    second.clear();
  });

  it('a copy that cannot be opened is counted, and the others are still saved', async () => {
    const relay = await start();
    relay.events.push(saved(T0, ['Soap'], 'other'));
    await groceryStore.load();
    add('Tea');
    add('Bleach', 'other');
    await kept(2);
    groceryStore.clear();
    const [damaged] = storage.rows('copies');
    storage.put('copies', { ...damaged, data: damaged.data.slice(1) });
    expect(await left()).toEqual({ unsaved: true, unopened: 1 });
    await groceryStore.saveEverything();
    expect(relay.events).toHaveLength(3);
    expect(await left()).toEqual({ unsaved: false, unopened: 1 });
  });

  it('storage that cannot be read: this tab’s own changes are still saved', async () => {
    const relay = await start();
    add('Tea');
    storage.state.blocked = true;
    expect(await left()).toEqual({ unsaved: true, unopened: 1 });
    await groceryStore.saveEverything();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('deleting: another open tab does not pick them up first', async () => {
    await start();
    add('Tea');
    await kept();
    const second = await secondTab();
    groceryStore.clear(true);
    await wait(50);
    expect(shown('shop', second)).toEqual(['Milk', 'Rice']);
    second.clear();
  });

  it('deleting while the signer is asked: nothing is sent, and nothing comes back', async () => {
    const relay = await start();
    let approve = () => {};
    h.onAsk = () => new Promise<void>((resolve) => (approve = resolve));
    add('Tea');
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(h.asks).toBe(1));
    await kept();
    groceryStore.clear(true);
    signedInAs.pubkey = '';
    setPubkey('');
    await deleteKept(A);
    approve();
    await wait(30);
    expect([relay.events.length, copies(), storage.rows('keys').length]).toEqual([1, 0, 0]);
  });
});

describe('the cook deleted them in another tab', () => {
  const remove = async () => {
    signedInAs.pubkey = '';
    await deleteKept(A);
  };
  /** Another tab, once signed back in, keeps something: that makes a new key. */
  const makeKey = async () => {
    const other = createKeptTab(A, 'grocery', parseKeptList);
    other.keep('x', () => ({}) as KeptList);
    await other.written();
    other.keep('x', null);
    await other.end();
  };
  /** Soup couldn't be saved here, and was deleted from another tab. */
  async function deletedSoup(
    now: 'out' | 'in' | 'in with a new key',
    change: () => void = () => add('Soup'),
    items?: string[]
  ) {
    const relay = await start(items);
    relay.refuses = true;
    change();
    await groceryStore.saveNow();
    await kept();
    await remove();
    if (now !== 'out') signedInAs.pubkey = A;
    if (now === 'in with a new key') await makeKey();
    relay.refuses = false;
    return relay;
  }

  it('before the save: the signer is not asked', async () => {
    const relay = await start();
    add('Soup');
    await kept();
    await remove();
    await groceryStore.saveNow();
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 0]);
  });

  it('while the signer is asked', async () => {
    const relay = await start();
    h.onAsk = remove;
    add('Soup');
    await kept();
    await groceryStore.saveNow();
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 1, 0]);
  });

  it('while relays are checked once more, after signing', async () => {
    const relay = await start();
    h.onAsk = async () => void (relay.slow = 200);
    add('Soup');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(h.asks).toBe(1));
    await kept();
    await wait(50);
    await remove();
    await saving;
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect(relay.events).toHaveLength(1);
  });

  it('after a save that failed, on Try again', async () => {
    const relay = await deletedSoup('in');
    await retry();
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 1, 0]);
    // What's changed from here on is saved as usual.
    add('Tea');
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await gone();
  });

  for (const now of ['out', 'in', 'in with a new key'] as const) {
    it(`signed ${now}, and something else added here: only that is shown, kept and sent`, async () => {
      const relay = await deletedSoup(now);
      add('Tea');
      await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice', 'Tea']));
      // Signed out, nothing may be kept in this browser.
      if (now === 'out') expect(copies()).toBe(0);
      else await kept();
      await groceryStore.saveNow();
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
      expect(everSent(relay, 'Soup')).toBe(false);
      await gone();
    });
  }

  it('an item changed there and taken off here since: it is off', async () => {
    const relay = await deletedSoup(
      'in with a new key',
      () => groceryStore.updateItem('shop', 'Rice', { quantity: '5' }),
      ['Milk', 'Rice 1', 'Eggs']
    );
    groceryStore.removeItem('shop', 'Rice');
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Eggs']);
  });

  it('ticks, amounts and removals: only the ones made since count', async () => {
    const relay = await deletedSoup(
      'in with a new key',
      () => {
        groceryStore.toggleItem('shop', 'Milk');
        groceryStore.removeItem('shop', 'Eggs');
      },
      ['Milk', 'Rice 1', 'Eggs']
    );
    groceryStore.updateItem('shop', 'Rice', { quantity: '3' });
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice 3', 'Eggs']);
  });

  it('took the deleted item off: nothing is sent', async () => {
    const relay = await deletedSoup('in with a new key');
    groceryStore.removeItem('shop', itemId('Soup'));
    // Noticed at the latest by the save, 2 seconds after the edit.
    await vi.waitFor(() => expect(groceryStore.hasUnsavedEdit('shop')).toBe(false), 4000);
    await settled();
    expect(shown()).toEqual(['Milk', 'Rice']);
    expect(relay.events).toHaveLength(1);
  });

  it('a new list no relay has goes too, also when another list was changed since', async () => {
    let id = '';
    const relay = await deletedSoup(
      'in with a new key',
      () => void groceryStore.addList('Party').then((list) => (id = list.id))
    );
    await vi.waitFor(() => expect(id).not.toBe(''));
    add('Tea');
    await groceryStore.saveNow();
    await settled();
    expect(get(groceryStore).lists.map((l) => l.id)).toEqual(['shop']);
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect(everSent(relay, 'Party')).toBe(false);
  });

  it('a new list that had reached a relay after all, and was changed since: both stay', async () => {
    const relay = await start();
    relay.refuses = true;
    const { id } = await groceryStore.addList('Party');
    await kept();
    relay.refuses = false;
    relay.quiet = true;
    add('Soup', id);
    void groceryStore.saveNow();
    await vi.waitFor(() => expect(held(relay, id)).toEqual(['Soup']));
    await remove();
    signedInAs.pubkey = A;
    relay.quiet = false;
    add('Tea', id);
    // The first send has to end before the next one: NDK gives it 2.5 seconds.
    await vi.waitFor(() => expect(held(relay, id)?.sort()).toEqual(['Soup', 'Tea']), 5000);
  });

  it('nothing was unsaved here when they signed out: the change is sent', async () => {
    const relay = await start();
    add('Soup');
    await groceryStore.saveNow();
    await gone();
    await remove();
    signedInAs.pubkey = A;
    add('Tea');
    await kept();
    await groceryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Soup', 'Tea']);
  });

  it('while saving another tab’s change to sign out: only the edit made since is sent', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', 'shop', second);
    await kept();
    let deleted = false;
    h.onAsk = async () => {
      if (deleted) return;
      deleted = true;
      await remove();
      signedInAs.pubkey = A;
      add('Tea');
    };
    await groceryStore.saveEverything();
    await groceryStore.saveNow();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect(everSent(relay, 'Oil')).toBe(false);
    second.clear();
  });

  it('the deleted one had reached a relay after all: that stays, with the new one', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Soup');
    const saving = groceryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    await remove();
    signedInAs.pubkey = A;
    relay.quiet = false;
    add('Tea');
    await saving;
    await groceryStore.saveNow();
    expect(held(relay)?.sort()).toEqual(['Milk', 'Rice', 'Soup', 'Tea']);
  });

  it('coming back to this tab is enough: the change goes before anything can be edited', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    groceryStore.init();
    const relay = await deletedSoup('in');
    page.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, why()]).toEqual([1, 1, undefined]);
    expect(get(groceryStore.saveStatus).saving).toEqual([]);
  });
});
