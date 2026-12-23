/**
 * Pantry changes kept in this browser until a relay has them (#1171): real NDK,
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
import { parseKeptPantry, type KeptPantry } from '$lib/pantry/keptPantry';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { TestRelay, type StoredEvent } from '../../test/testRelay';
import { pantryStore } from './pantryStore';

type Store = typeof pantryStore;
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

/** `Milk ✓` is a staple, `Milk 2` is two of them. */
function item(text: string) {
  const [, name, quantity, tick] = /^(\w+)(?: (\d+))?( ✓)?$/.exec(text)!;
  return {
    ...{ id: name, name, normalizedName: name.toLowerCase(), createdAt: 1, updatedAt: 1 },
    ...(quantity ? { quantity: Number(quantity) } : {}),
    ...(tick ? { isStaple: true } : {})
  };
}
const textOf = (i: { name: string; quantity?: number; isStaple?: boolean }) =>
  `${i.name}${i.quantity ? ` ${i.quantity}` : ''}${i.isStaple ? ' ✓' : ''}`;
function saved(at: number, items: string[], schemaVersion = 1): StoredEvent {
  const body = { schemaVersion, items: items.map(item), createdAt: T0, updatedAt: at };
  return finalizeEvent(
    { kind: 30078, created_at: at, tags: [['d', 'pantry']], content: JSON.stringify(body) },
    alice
  );
}
/** What a relay has now, as it decides that. */
function held(relay: TestRelay) {
  const [found] = [...relay.events].sort(
    (a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1)
  );
  return found && JSON.parse(found.content).items.map(textOf);
}
const everSent = (relay: TestRelay, text: string) =>
  relay.events.some((e) => e.content.includes(text));
const shown = (store: Store = pantryStore) => get(store).pantry.items.map(textOf);
const why = (store: Store = pantryStore) => get(store).notSaved;
const unsaved = () => get(pantryStore).unsaved;
const add = (name: string, store: Store = pantryStore) => store.addItems(name);
const itemId = (name: string, store: Store = pantryStore) =>
  get(store).pantry.items.find((i) => i.name === name)!.id;
const retry = (store: Store = pantryStore) => store.retrySave(askAgain());
const later = () => Math.floor(Date.now() / 1000) + 3600;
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
    expect([get(pantryStore.saveStatus).saving, get(pantryStore).saving]).toEqual([[], false])
  );
const left = () => pantryStore.unsent();
const NOTHING = { unsaved: false, unopened: 0 };

/** What is kept from now on, before it's encrypted. */
function watchKept() {
  const made = vi.spyOn(JSON, 'stringify');
  return (): KeptPantry =>
    (made.mock.results as { value: unknown }[])
      .map((r): string => String(r.value))
      .filter((text) => text.startsWith('{"name":"pantry"'))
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
  await pantryStore.load();
  return relay;
}
/** The page closes, with everything in memory lost, and the pantry is opened again. */
async function comeBack() {
  await written();
  expect(copies()).toBeGreaterThan(0);
  pantryStore.clear();
  storage.stopSaving();
  await pantryStore.load();
}
/** Tabs a test opened. One left open would take, and send, what the next tests keep. */
const opened: Store[] = [];
/** Another tab, or a new visit, with its own copy of every module. Nothing is loaded yet. */
async function newPage(): Promise<Store> {
  vi.resetModules();
  const second = (await import('./pantryStore')).pantryStore;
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
  for (const store of [pantryStore, ...opened.splice(0)]) {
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
    pantryStore.clear();
    await pantryStore.putBackKept();
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
    expect(get(pantryStore.saveStatus).saving).toEqual(['pantry']);
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    await gone();
    pantryStore.clear();
    await pantryStore.load();
    await settled();
    expect(relay.events).toHaveLength(2);
  });

  it('is kept as it is after the edit, not before it', async () => {
    await start();
    add('Tea');
    pantryStore.toggleStaple('Milk');
    await kept();
    pantryStore.clear();
    await pantryStore.putBackKept();
    expect(shown()).toEqual(['Milk ✓', 'Rice', 'Tea']);
  });

  it('keeps nothing that a relay has, and keeps what none has', async () => {
    const relay = await start();
    expect(copies()).toBe(0);
    relay.refuses = true;
    add('Tea');
    await pantryStore.saveNow();
    expect(why()).toBe('unconfirmed');
    await kept();
    relay.refuses = false;
    await retry();
    expect(why()).toBeNull();
    await gone();
  });

  it('a save a relay has is not kept again with the next change', async () => {
    const relay = await start();
    add('Tea');
    await pantryStore.saveNow();
    await gone();
    const lastKept = watchKept();
    relay.refuses = true;
    add('Oil');
    await pantryStore.saveNow();
    await kept();
    // Only the save that failed.
    expect(lastKept().sent.map((s) => s.pantry.items.length)).toEqual([4]);
  });

  it('nor is one that something newer has replaced', async () => {
    const relay = await start();
    const lastKept = watchKept();
    relay.refuses = true;
    add('Tea');
    await pantryStore.saveNow();
    relay.events.push(saved(later(), ['Milk', 'Rice', 'Eggs']));
    await retry();
    await kept();
    expect(lastKept().sent.map((s) => s.pantry.items.map((i) => i.name))).toEqual([
      ['Milk', 'Rice', 'Eggs', 'Tea']
    ]);
  });

  it('may have been sent just before the page closed: what relays have stays', async () => {
    const relay = await signIn();
    const closed = createKeptTab(A, 'pantry', parseKeptPantry);
    const pantry = JSON.parse(saved(T0, ['Milk']).content);
    closed.keep('pantry', () => ({
      ...{ pantry, base: null, have: { at: 0, id: '' }, sent: [], signed: null }
    }));
    await closed.end();
    relay.events = [saved(T0, ['Eggs'])];
    await pantryStore.putBackKept();
    await settled();
    expect(held(relay)?.sort()).toEqual(['Eggs', 'Milk']);
  });

  it('newer changes somewhere else: both are kept', async () => {
    const relay = await start();
    add('Tea');
    pantryStore.toggleStaple('Milk');
    pantryStore.removeItem('Rice');
    await kept();
    relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
    await comeBack();
    await settled();
    expect(held(relay)).toEqual(['Milk ✓', 'Eggs', 'Tea']);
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
    void pantryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    await comeBack();
    await settled();
    await gone();
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('Try again after 10 minutes signs it again: a relay may not want one that old', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await pantryStore.saveNow();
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
    await pantryStore.saveNow();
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
    void pantryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    pantryStore.removeItem(itemId('Tea'));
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
    await pantryStore.load();
    await pantryStore.putBackKept();
    await wait(2100);
    expect(h.asks).toBe(1);
    await retry();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('nothing kept: the pantry loads without waiting for the session', async () => {
    h.restored = new Promise(() => {});
    await start();
    expect(shown()).toEqual(['Milk', 'Rice']);
  });

  it('storage that is full or blocked changes nothing else', async () => {
    for (const problem of ['full', 'blocked'] as const) {
      storage.state[problem] = true;
      const relay = await start();
      add('Tea');
      await pantryStore.saveNow();
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
      // What can't be read may hold changes, so signing out asks about it.
      expect(await left()).toEqual({ unsaved: false, unopened: problem === 'blocked' ? 1 : 0 });
      storage.state[problem] = false;
      pantryStore.clear();
    }
  });
});

describe('only the pantry', () => {
  it('a first pantry that no relay has comes back, and is sent', async () => {
    const relay = await signIn();
    await pantryStore.load();
    add('Tea');
    await kept();
    await comeBack();
    await settled();
    expect([shown(), held(relay), h.asks]).toEqual([['Tea'], ['Tea'], 1]);
    await gone();
  });

  it('put back after this tab loaded a newer one: the changes go on top of it', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', second);
    await kept();
    relay.events.push(saved(T0 + 10, ['Milk', 'Eggs']));
    pantryStore.clear();
    await pantryStore.load();
    expect(shown()).toEqual(['Milk', 'Eggs']);
    second.clear();
    await vi.waitFor(() => expect(held(relay)).toEqual(['Milk', 'Eggs', 'Oil']));
    expect(shown()).toEqual(['Milk', 'Eggs', 'Oil']);
    await gone();
  });

  it('a newer app changed it meanwhile: nothing is sent, and using that one deletes the copy', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    relay.events.push(saved(T0 + 10, ['Milk'], 2));
    for (let visit = 0; visit < 2; visit++) {
      await comeBack();
      await settled();
      expect([why(), shown(), h.asks, copies()]).toEqual([
        'newer-app',
        ['Milk', 'Rice', 'Tea'],
        0,
        1
      ]);
    }
    pantryStore.useNewer();
    expect(get(pantryStore)).toMatchObject({ readOnly: true, unsaved: false });
    expect(shown()).toEqual(['Milk']);
    await gone();
    expect(relay.events).toHaveLength(2);
  });

  it('the same when this tab had already loaded the newer app’s', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', second);
    await kept();
    relay.events.push(saved(T0 + 10, ['Milk'], 2));
    pantryStore.clear();
    await pantryStore.load();
    expect(get(pantryStore).readOnly).toBe(true);
    second.clear();
    await vi.waitFor(() => expect(why()).toBe('newer-app'));
    expect([shown(), copies(), relay.events.length]).toEqual([['Milk', 'Rice', 'Oil'], 1, 2]);
  });

  it('a load that finds a newer one while the signer is asked: that one is not lost', async () => {
    const relay = await start();
    let approve = () => {};
    h.onAsk = (ask: number) =>
      ask === 1 ? new Promise<void>((r) => (approve = r)) : Promise.resolve();
    add('Tea');
    const saving = pantryStore.saveNow();
    await vi.waitFor(() => expect(h.asks).toBe(1));
    relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
    const loading = pantryStore.load();
    await wait(50);
    approve();
    await Promise.all([saving, loading]);
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
    expect(shown()).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
  });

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
    const loading = pantryStore.load();
    await vi.waitFor(() => expect(answer).toBeDefined());
    return async () => {
      answer!();
      await loading;
    };
  }

  it('a load and the save both find the same newer one: the signer is asked once for it', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
      await answerLoad();
    };
    add('Tea');
    await pantryStore.saveNow();
    const all = ['Milk', 'Rice', 'Eggs', 'Tea'];
    expect([held(relay), shown(), relay.events.length]).toEqual([all, all, 3]);
    // For the edit, and again with Eggs.
    expect(h.asks).toBe(2);
    await gone();
  });

  it('a load finds one, and the save an even newer one: nothing in that is taken off', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(saved(T0 + 10, ['Milk', 'Rice', 'Eggs']));
      await answerLoad();
      relay.events.push(saved(T0 + 20, ['Milk', 'Rice', 'Eggs', 'Oil']));
    };
    add('Tea');
    await pantryStore.saveNow();
    const all = ['Milk', 'Rice', 'Eggs', 'Oil', 'Tea'];
    expect([held(relay), shown(), h.asks]).toEqual([all, all, 2]);
  });

  /** The load's answer comes while the edit is being sent. */
  async function foundWhileSending(edit: () => void, found: StoredEvent, items?: string[]) {
    const relay = await start(items);
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    edit();
    const saving = pantryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, found);
    await answerLoad();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    return relay;
  }

  for (const [which, at] of [
    ['newer', later],
    ['older', () => T0 + 10]
  ] as const) {
    const found = (items: string[]) => saved(at(), items);
    const when = `while the edit is being sent, with a date ${which} than the edit’s`;

    it(`a load that finds one ${when}`, async () => {
      const relay = await foundWhileSending(() => add('Tea'), found(['Milk', 'Rice', 'Eggs']));
      const all = ['Milk', 'Rice', 'Eggs', 'Tea'];
      expect([held(relay), shown(), unsaved()]).toEqual([all, all, false]);
      expect(h.asks).toBe(2);
      await gone();
    });

    // Nothing here is missing from the other one, but relays may keep this one.
    for (const [same, edit, theirs, all] of [
      ['item', () => add('Tea'), ['Milk', 'Rice', 'Tea', 'Eggs'], ['Milk', 'Rice', 'Tea', 'Eggs']],
      ['removal', () => pantryStore.removeItem('Rice'), ['Milk', 'Eggs'], ['Milk', 'Eggs']],
      [
        'staple mark',
        () => pantryStore.toggleStaple('Milk'),
        ['Milk ✓', 'Rice', 'Eggs'],
        ['Milk ✓', 'Rice', 'Eggs']
      ]
    ] as const) {
      it(`a load that finds one with the same ${same} ${when}`, async () => {
        const relay = await foundWhileSending(edit, found([...theirs]));
        expect([held(relay), shown(), unsaved()]).toEqual([all, all, false]);
        expect(h.asks).toBe(which === 'older' ? 2 : 1);
        await gone();
      });
    }
  }

  it('a load that finds one without any other change: the signer is not asked again', async () => {
    const relay = await foundWhileSending(() => add('Tea'), saved(T0 + 10, ['Milk', 'Rice']));
    expect([held(relay), shown(), h.asks]).toEqual([
      ['Milk', 'Rice', 'Tea'],
      ['Milk', 'Rice', 'Tea'],
      1
    ]);
    await gone();
  });

  it('changed again within a second of a save that failed: dated after that one', async () => {
    const relay = await start();
    vi.useFakeTimers({ toFake: ['Date'] });
    const tried: StoredEvent[] = [];
    const handle = relay.handle.bind(relay);
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      if (message[0] === 'EVENT') tried.push(message[1]);
      handle(socket, message);
    });
    relay.refuses = true;
    add('Tea');
    await pantryStore.saveNow();
    relay.refuses = false;
    add('Oil');
    await pantryStore.saveNow();
    // Relays that did take the first one would otherwise pick between them by id.
    expect(tried).toHaveLength(2);
    expect(tried[1].created_at).toBe(tried[0].created_at + 1);
  });

  it('a declined signer is not asked again by opening another page', async () => {
    await start();
    h.onAsk = async () => Promise.reject(new Error('declined'));
    add('Tea');
    await pantryStore.saveNow();
    await pantryStore.saveNow();
    expect([h.asks, why()]).toEqual([1, 'refused']);
    // A new edit is a new question.
    add('Oil');
    await pantryStore.saveNow();
    expect(h.asks).toBe(2);
  });

  it('after a change of another tab could not be saved, this one can still load', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    add('Oil', second);
    await second.saveNow();
    await kept();
    pantryStore.clear();
    await pantryStore.saveEverything();
    expect(get(pantryStore)).toMatchObject({ initialized: false, unsaved: false, notSaved: null });
    await pantryStore.load();
    expect(shown()).toEqual(['Milk', 'Rice']);
    second.clear();
  });
});

describe('a locked passkey session', () => {
  it('shows and sends nothing until it is unlocked, then sends it by itself, once', async () => {
    const relay = await start();
    add('Tea');
    await kept();
    pantryStore.clear();
    h.passkeyLocked = true;
    h.locked = 'Milk';
    const opened = vi.spyOn(crypto.subtle, 'decrypt');
    await pantryStore.load();
    await pantryStore.saveEverything();
    expect(shown()).toEqual([]);
    expect(opened).not.toHaveBeenCalled();
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);

    h.passkeyLocked = false;
    h.locked = '';
    [...h.onAuth].forEach((listener) => listener());
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice', 'Tea']));
    // It was locked, and isn't any more.
    expect(get(pantryStore)).toMatchObject({ decryptFailed: false, readOnly: false });
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect([h.asks, h.onAuth.size]).toEqual([1, 0]);
    await gone();
  });
});

it('another account never sees, sends or is asked about them, and they wait for the first', async () => {
  const relay = await start();
  pantryStore.init();
  add('Tea');
  await kept();
  client.signer = signerOf(bob);
  signedInAs.pubkey = B;
  setPubkey(B);
  await pantryStore.load();
  expect(shown()).toEqual([]);
  expect(await left()).toEqual(NOTHING);
  await pantryStore.saveEverything();
  expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);
  // Signing the second account out leaves the first one's.
  signedInAs.pubkey = '';
  await deleteKept(B);
  expect(copies()).toBe(1);
  client.signer = signerOf(alice);
  signedInAs.pubkey = A;
  setPubkey(A);
  await pantryStore.load();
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
      pantryStore.init();
      const relay = await start();
      add('Tea');
      if (how === 'hidden') {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new Event('visibilitychange'));
      } else page.dispatchEvent(new Event(how, { cancelable: true }));
      // Well before the 2 seconds it waits for more edits.
      await vi.waitFor(() => expect(held(relay)).toContain('Tea'), 500);
      await settled();
      pantryStore.destroy();
      pantryStore.clear();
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
    expect(get(pantryStore.saveStatus).failed).toEqual(['pantry']);
  }, 20000);

  it('the status: saving, not saved, saved', async () => {
    const relay = await start();
    const status = () => get(pantryStore.saveStatus);
    relay.refuses = true;
    add('Tea');
    expect(status()).toEqual({ saving: ['pantry'], failed: [], saved: null });
    await pantryStore.saveNow();
    expect(status()).toEqual({ saving: [], failed: ['pantry'], saved: null });
    relay.refuses = false;
    const saving = retry();
    expect(status().saving).toEqual(['pantry']);
    await saving;
    expect(status()).toEqual({ saving: [], failed: [], saved: 'pantry' });
  });

  it('an item kept because it changed somewhere else is not a failure', async () => {
    const relay = await start();
    pantryStore.removeItem('Rice');
    relay.events.push(saved(T0 + 9, ['Milk', 'Rice 3']));
    await pantryStore.saveNow();
    expect(get(pantryStore).kept).toEqual(['Rice']);
    expect(get(pantryStore.saveStatus).failed).toEqual([]);
    await gone();
  });
});

describe('two tabs', () => {
  it('both changed it, and both closed: both changes are sent', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Tea');
    add('Oil', second);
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
    add('Oil', second);
    await second.saveNow();
    await kept();
    pantryStore.clear();
    await pantryStore.load();
    expect(shown()).toEqual(['Milk', 'Rice']);
    relay.refuses = false;
    // This tab has saved something newer by then: the other's change goes on top.
    add('Tea');
    await pantryStore.saveNow();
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
    pantryStore.clear();
    expect(await left()).toEqual({ unsaved: true, unopened: 0 });
    expect([shown(), h.asks]).toEqual([[], 0]);
  });

  it('saves them all, other tabs’ too', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', second);
    add('Tea');
    await kept(2);
    await pantryStore.saveEverything();
    expect(held(relay)?.sort()).toEqual(['Milk', 'Oil', 'Rice', 'Tea']);
    await vi.waitFor(async () => expect(await left()).toEqual(NOTHING));
    second.clear();
  });

  it('resolves with the change still unsaved when relays refuse, or a newer app changed it', async () => {
    const relay = await start();
    relay.refuses = true;
    add('Tea');
    await pantryStore.saveEverything();
    expect((await left()).unsaved).toBe(true);
    relay.refuses = false;
    relay.events.push(saved(later(), ['Milk'], 2));
    await pantryStore.saveEverything();
    expect(why()).toBe('newer-app');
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
    pantryStore.clear();
    await pantryStore.load();
    await pantryStore.saveEverything();
    expect((await left()).unsaved).toBe(true);
    // Never a copy of this tab's as well: it would bring the change back later.
    expect(copies()).toBe(1);
    relay.refuses = false;
    return { relay, second };
  }

  it('another open tab’s change is never kept twice', async () => {
    await start();
    const second = await secondTab();
    add('Oil', second);
    await kept();
    let during = 0;
    h.onAsk = async () => {
      await wait(30);
      during = copies();
    };
    await pantryStore.saveEverything();
    expect(during).toBe(1);
    second.clear();
  });

  it('nor sent later, when this tab’s own change was first and failed', async () => {
    const relay = await start();
    const second = await secondTab();
    relay.refuses = true;
    add('Tea');
    add('Oil', second);
    await kept(2);
    await pantryStore.saveEverything();
    relay.refuses = false;
    await retry();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await kept(1);
    second.clear();
  });

  it('another open tab’s change that could not be saved is left to that tab', async () => {
    const { relay, second } = await borrowedInVain((tab) => add('Oil', tab));
    expect([shown(), why(), unsaved()]).toEqual([['Milk', 'Rice'], null, false]);
    await retry(second);
    second.removeItem(itemId('Oil', second));
    await second.saveNow();
    add('Tea');
    await pantryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    second.clear();
  });

  it('an edit made here while another tab’s change is being saved stays', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', second);
    await kept();
    relay.refuses = true;
    h.onAsk = async (ask: number) => {
      if (ask === 1) add('Tea');
    };
    await pantryStore.saveEverything();
    expect(shown()).toEqual(['Milk', 'Rice', 'Tea']);
    // Both are kept: the edit by this tab, the other by its own.
    await kept(2);
    relay.refuses = false;
    await retry();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await kept(1);
    second.clear();
  });

  it('a copy that cannot be opened is counted, and the other is still saved', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Tea');
    await kept();
    const [damaged] = storage.rows('copies');
    add('Oil', second);
    await kept(2);
    for (const store of [pantryStore, second]) store.clear();
    await wait(20);
    storage.put('copies', { ...damaged, data: damaged.data.slice(1) });
    expect(await left()).toEqual({ unsaved: true, unopened: 1 });
    await pantryStore.saveEverything();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Oil']);
    expect(await left()).toEqual({ unsaved: false, unopened: 1 });
  });

  it('storage that cannot be read: this tab’s own changes are still saved', async () => {
    const relay = await start();
    add('Tea');
    storage.state.blocked = true;
    expect(await left()).toEqual({ unsaved: true, unopened: 1 });
    await pantryStore.saveEverything();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
  });

  it('deleting: another open tab does not pick them up first', async () => {
    await start();
    add('Tea');
    await kept();
    const second = await secondTab();
    pantryStore.clear(true);
    await wait(50);
    expect(shown(second)).toEqual(['Milk', 'Rice']);
    second.clear();
  });

  it('deleting while the signer is asked: nothing is sent, and nothing comes back', async () => {
    const relay = await start();
    let approve = () => {};
    h.onAsk = () => new Promise<void>((resolve) => (approve = resolve));
    add('Tea');
    void pantryStore.saveNow();
    await vi.waitFor(() => expect(h.asks).toBe(1));
    await kept();
    pantryStore.clear(true);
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
    const other = createKeptTab(A, 'pantry', parseKeptPantry);
    other.keep('x', () => ({}) as KeptPantry);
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
    await pantryStore.saveNow();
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
    await pantryStore.saveNow();
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 0]);
  });

  it('while the signer is asked', async () => {
    const relay = await start();
    h.onAsk = remove;
    add('Soup');
    await kept();
    await pantryStore.saveNow();
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 1, 0]);
  });

  it('while relays are checked once more, after signing', async () => {
    const relay = await start();
    h.onAsk = async () => void (relay.slow = 200);
    add('Soup');
    const saving = pantryStore.saveNow();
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
    await pantryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    await gone();
  });

  for (const now of ['out', 'in', 'in with a new key'] as const) {
    it(`signed ${now}, and something else added here: only that is shown, kept and sent`, async () => {
      const relay = await deletedSoup(now);
      // Slow enough to see the copy before it's saved.
      relay.slow = 100;
      add('Tea');
      await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice', 'Tea']));
      // Signed out, nothing may be kept in this browser.
      if (now === 'out') expect(copies()).toBe(0);
      else await kept();
      relay.slow = 0;
      await pantryStore.saveNow();
      expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
      expect(everSent(relay, 'Soup')).toBe(false);
      await gone();
    });
  }

  it('an item changed there and taken off here since: it is off', async () => {
    const relay = await deletedSoup(
      'in with a new key',
      () => pantryStore.updateItem('Rice', { quantityText: '5' }),
      ['Milk', 'Rice 1', 'Eggs']
    );
    pantryStore.removeItem('Rice');
    await pantryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Eggs']);
  });

  it('ticks, amounts and removals: only the ones made since count', async () => {
    const relay = await deletedSoup(
      'in with a new key',
      () => {
        pantryStore.toggleStaple('Milk');
        pantryStore.removeItem('Eggs');
      },
      ['Milk', 'Rice 1', 'Eggs']
    );
    pantryStore.updateItem('Rice', { quantityText: '3' });
    await pantryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice 3', 'Eggs']);
  });

  it('took the deleted item off: nothing is sent', async () => {
    const relay = await deletedSoup('in with a new key');
    pantryStore.removeItem(itemId('Soup'));
    await vi.waitFor(() => expect(unsaved()).toBe(false));
    await settled();
    expect(shown()).toEqual(['Milk', 'Rice']);
    expect(relay.events).toHaveLength(1);
  });

  it('nothing was unsaved here when they signed out: the change is sent', async () => {
    const relay = await start();
    add('Soup');
    await pantryStore.saveNow();
    await gone();
    await remove();
    signedInAs.pubkey = A;
    relay.slow = 100;
    add('Tea');
    await kept();
    await pantryStore.saveNow();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Soup', 'Tea']);
  });

  it('while saving another tab’s change to sign out: only the edit made since is sent', async () => {
    const relay = await start();
    const second = await secondTab();
    add('Oil', second);
    await kept();
    let deleted = false;
    h.onAsk = async () => {
      if (deleted) return;
      deleted = true;
      await remove();
      signedInAs.pubkey = A;
      add('Tea');
    };
    await pantryStore.saveEverything();
    await pantryStore.saveNow();
    await settled();
    expect(held(relay)).toEqual(['Milk', 'Rice', 'Tea']);
    expect(everSent(relay, 'Oil')).toBe(false);
    second.clear();
  });

  it('the deleted one had reached a relay after all: that stays, with the new one', async () => {
    const relay = await start();
    relay.quiet = true;
    add('Soup');
    const saving = pantryStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    await remove();
    signedInAs.pubkey = A;
    relay.quiet = false;
    add('Tea');
    await saving;
    await pantryStore.saveNow();
    expect(held(relay)?.sort()).toEqual(['Milk', 'Rice', 'Soup', 'Tea']);
  });

  it('coming back to this tab is enough: the change goes before anything can be edited', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    pantryStore.init();
    const relay = await deletedSoup('in');
    page.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(shown()).toEqual(['Milk', 'Rice']));
    expect([relay.events.length, h.asks, why()]).toEqual([1, 1, null]);
    expect(get(pantryStore.saveStatus).saving).toEqual([]);
  });
});
