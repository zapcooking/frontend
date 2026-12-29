/**
 * Loading grocery lists (#1089): real NDK, store and service against small
 * relays in memory. Only the network, sign-in, the relay list and encryption
 * are faked.
 *
 * The relays don't use real sockets: `withoutWaiting` moves the clock on without
 * knowing about replies still on their way, so on a busy machine a real relay
 * could be given up on before its answer arrived.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const h = vi.hoisted(() => ({
  writeRelays: [] as string[],
  connected: true,
  /** Each text the signer was to unlock, with the options. */
  decrypts: [] as Array<[string, { again?: unknown; alongside?: unknown } | undefined]>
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
  encrypt: async (_to: string, text: string) => ({ ciphertext: text }),
  decrypt: async (_from: string, text: string, _method: string, options?: object) => {
    h.decrypts.push([text, options]);
    if (text.startsWith('LOCKED') || !h.connected) throw new Error('denied');
    return text;
  }
}));
vi.mock('$lib/extensionRestore', () => ({ whenExtensionRestored: async () => {} }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) })
}));
vi.mock('$lib/signerConnected', () => ({ isSignerConnected: () => h.connected }));

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { readCurrentGroceryLists } from '$lib/services/groceryService';
import { groceryStore, LockedListError } from './groceryStore';
import { askAgain, noteDecline, type AskAgain } from '$lib/askAgain';
import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';

const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

type StoredEvent = ReturnType<typeof finalizeEvent>;

/** Relays that can be reached, by address. */
const reachable = new Map<string, TestRelay>();

/** The browser's WebSocket, connected to a TestRelay. Everything arrives a turn later, in order. */
class TestSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private relay?: TestRelay;

  constructor(url: string) {
    setImmediate(() => {
      if (this.readyState !== 0) return;
      this.relay = reachable.get(new URL(url).host);
      if (!this.relay) {
        this.onerror?.(new Error('connection refused'));
        return this.close();
      }
      this.relay.sockets.add(this);
      this.readyState = TestSocket.OPEN;
      this.onopen?.();
    });
  }
  /** From the app to the relay. */
  send(text: string) {
    setImmediate(() => {
      if (this.readyState === TestSocket.OPEN) this.relay!.handle(this, JSON.parse(text));
    });
  }
  /** From the relay to the app. */
  reply(message: unknown[]) {
    const data = JSON.stringify(message);
    setImmediate(() => {
      if (this.readyState === TestSocket.OPEN) this.onmessage?.({ data });
    });
  }
  close() {
    if (this.readyState > TestSocket.OPEN) return;
    this.readyState = 3;
    this.relay?.sockets.delete(this);
    setImmediate(() => this.onclose?.());
  }
}
// Not vi.stubGlobal: a test that clears its own stubs would bring back the real one.
globalThis.WebSocket = TestSocket as unknown as typeof WebSocket;

let relayCount = 0;

/** A relay that answers newest first, up to `cap` events per request. */
class TestRelay {
  events: StoredEvent[] = [];
  cap = 500;
  /** Connected, but never answers. */
  silent = false;
  /** Refuses saves. */
  refuses = false;
  /** Sends records after 1 second, and says it's finished after 5. */
  slow = false;
  /** Sends records, but never says it's finished. */
  stalls = false;
  sockets = new Set<TestSocket>();
  private host = `relay${++relayCount}.test`;

  constructor() {
    reachable.set(this.host, this);
  }
  get url() {
    return `ws://${this.host}`;
  }
  close() {
    reachable.delete(this.host);
    for (const socket of [...this.sockets]) socket.close();
  }
  handle(socket: TestSocket, [type, id, ...filters]: [string, unknown, ...any[]]) {
    if (this.silent) return;
    if (type === 'EVENT') {
      const event = id as StoredEvent;
      if (this.refuses) {
        socket.reply(['OK', event.id, false, 'blocked: not allowed']);
        return;
      }
      this.events.push(event);
      socket.reply(['OK', event.id, true, '']);
      return;
    }
    if (type !== 'REQ') return;
    const tagged = (e: StoredEvent, name: string, values?: string[]) =>
      !values || e.tags.some((t) => t[0] === name && values.includes(t[1]));
    const found = filters.flatMap((filter) =>
      this.events
        .filter((e) => !filter.kinds || filter.kinds.includes(e.kind))
        .filter((e) => tagged(e, 'd', filter['#d']) && tagged(e, 'a', filter['#a']))
        .filter((e) => filter.until === undefined || e.created_at <= filter.until)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Math.min(filter.limit ?? this.cap, this.cap))
    );
    const sendFound = () => {
      for (const event of found) socket.reply(['EVENT', id, event]);
    };
    const finish = () => socket.reply(['EOSE', id]);
    if (this.slow) {
      setTimeout(sendFound, 1000);
      setTimeout(finish, 5000);
    } else {
      sendFound();
      if (!this.stalls) finish();
    }
  }
}

const secret = generateSecretKey();
const me = getPublicKey(secret);
const T0 = 1_760_000_000;

function record(d: string, createdAt: number, content: string): StoredEvent {
  return finalizeEvent({ kind: 30078, created_at: createdAt, tags: [['d', d]], content }, secret);
}
/** Lowest id first. Ids are random, so sign a few and sort them: never wait for a lucky one. */
const byId = (events: StoredEvent[]) => events.sort((a, b) => (a.id < b.id ? -1 : 1));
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

const saved = (relay: TestRelay) => relay.events[relay.events.length - 1];
const state = () => get(groceryStore) as any;
const notice = (id: string) => get(groceryStore.notices)[id];
const ids = () =>
  state()
    .lists.map((l: { id: string }) => l.id)
    .sort();

/** Runs `work` with timers sped up: for relays that never answer. */
async function withoutWaiting(work: () => Promise<unknown>) {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
  });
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
  h.connected = true;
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

  it('keeps going when the relay sends fewer than it was asked for', async () => {
    const [relay] = await signIn();
    relay.cap = 20;
    // Several records share each second, so pages end partway through one.
    relay.events = Array.from({ length: 95 }, (_, i) => listEvent(`l${i}`, T0 + Math.floor(i / 7)));
    await groceryStore.load();
    expect(state().lists).toHaveLength(95);
    expect(state().loadFailed).toBe(false);
  });

  it('combines relays, using the newest version of each list', async () => {
    const [one, two] = await signIn(2);
    // Each relay is ahead on one list, so neither's answer arriving last is enough.
    one.events = [listEvent('a', T0, 'old'), listEvent('b', T0 + 9, 'new'), listEvent('c', T0)];
    two.events = [listEvent('a', T0 + 9, 'new'), listEvent('b', T0, 'old'), listEvent('d', T0)];
    await groceryStore.load();
    expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    const titles = state().lists.map((l: { title: string }) => l.title);
    expect(titles.filter((t: string) => t === 'new')).toHaveLength(2);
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

    // Trying again once the relay answers clears the failure.
    relay.silent = false;
    await groceryStore.load();
    expect(state()).toMatchObject({ loadFailed: false, initialized: true });
    expect(ids()).toEqual(['a']);
  });

  it('shows the lists it found, and that some may be missing', async () => {
    const [one, two, three] = await signIn(3);
    one.events = [listEvent('a', T0)];
    two.silent = three.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(ids()).toEqual(['a']);
    expect(state()).toMatchObject({ loadFailed: true, initialized: false });
  });

  it('is fine when half the relays answer', async () => {
    const [one, two] = await signIn(2);
    one.events = [listEvent('a', T0)];
    two.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(ids()).toEqual(['a']);
    expect(state()).toMatchObject({ loadFailed: false, initialized: true });
  });

  it('fails when the relay cannot be reached', async () => {
    const [relay] = await signIn();
    relay.close();
    await vi.waitFor(() => expect(client.pool.connectedRelays()).toHaveLength(0));
    await withoutWaiting(() => groceryStore.load());
    expect(state()).toMatchObject({ loadFailed: true, initialized: false });
  });
});

describe('lists already on screen', () => {
  it('removes one deleted elsewhere, once a load is complete', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0), listEvent('b', T0)];
    await groceryStore.load();
    relay.events = [listEvent('a', T0)];
    await groceryStore.load();
    expect(ids()).toEqual(['a']);
  });

  it('keeps an edit that is not saved yet', async () => {
    const [relay] = await signIn();
    // Dated ahead of this device's clock, so dates alone would drop the edit.
    relay.events = [listEvent('a', Math.floor(Date.now() / 1000) + 60, 'before')];
    await groceryStore.load();
    groceryStore.updateList('a', { title: 'after' });
    await groceryStore.load();
    expect(state().lists[0].title).toBe('after');
  });

  it('keeps a list made while loading', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0)];
    const loading = groceryStore.load();
    const made = await groceryStore.addList('Made meanwhile');
    await loading;
    expect(ids()).toEqual(['a', made.id].sort());
  });

  it('drops them when another account signs in, and ignores a load from before', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0)];
    await groceryStore.load();
    const late = groceryStore.load();
    setPubkey('b'.repeat(64));
    await late;
    expect(state()).toMatchObject({ lists: [], loading: false, initialized: false });
  });
});

it('shows the normal empty state for an account with no lists', async () => {
  const [relay] = await signIn();
  relay.events = others(3, T0);
  await groceryStore.load();
  expect(state()).toMatchObject({ lists: [], initialized: true, loading: false, error: null });
  expect(state().loadFailed).toBeFalsy();
});

describe('when two of the four write relays never store lists', () => {
  async function setup() {
    const [storeA, storeB, emptyA, emptyB] = await signIn(4);
    storeA.events = [listEvent('dinner', T0)];
    storeB.events = [listEvent('dinner', T0)];
    void emptyA;
    void emptyB;
    return { storeA, storeB };
  }
  it('first load while both storing relays are silent', async () => {
    const { storeA, storeB } = await setup();
    storeA.silent = storeB.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect({ ids: ids(), init: state().initialized, failed: state().loadFailed }).toEqual({
      ids: [],
      init: false,
      failed: true
    });
  });
  it('reload while both storing relays are silent', async () => {
    const { storeA, storeB } = await setup();
    await groceryStore.load();
    expect(ids()).toEqual(['dinner']);
    storeA.silent = storeB.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect({ ids: ids(), failed: state().loadFailed }).toEqual({ ids: ['dinner'], failed: true });
  });
  it('control: one storing relay answers', async () => {
    const { storeA } = await setup();
    storeA.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(ids()).toEqual(['dinner']);
  });
});

it('never clears saved lists when no relay that answered has any records', async () => {
  const [storing, empty] = await signIn(2);
  storing.events = [listEvent('a', T0)];
  await groceryStore.load();
  // Even when every relay answers.
  storing.events = [];
  empty.events = [];
  await groceryStore.load();
  expect(ids()).toEqual(['a']);
  expect(state().loadFailed).toBe(true);
});

it('waits for a slow relay once it starts sending records the others lack', async () => {
  const [, , slow] = await signIn(3);
  slow.events = [listEvent('a', T0), listEvent('b', T0 + 1)];
  slow.slow = true;
  await withoutWaiting(() => groceryStore.load());
  expect(ids()).toEqual(['a', 'b']);
  expect(state()).toMatchObject({ loadFailed: false, initialized: true });
});

it('lets a new cook carry on when their first list could not be saved', async () => {
  const [relay] = await signIn();
  relay.refuses = true;
  const made = await groceryStore.addList('First list');
  await groceryStore.load();
  expect(ids()).toEqual([made.id]);
  expect(state()).toMatchObject({ loadFailed: false, initialized: true });
});

it('shows lists from a relay that stops partway, with the notice', async () => {
  const [relay] = await signIn();
  relay.events = [listEvent('a', T0)];
  relay.stalls = true;
  await withoutWaiting(() => groceryStore.load());
  expect(ids()).toEqual(['a']);
  expect(state()).toMatchObject({ loadFailed: true, initialized: false });
});

describe('saving', () => {
  it("keeps another app's fields and links, and is dated after the version it replaces", async () => {
    const [relay] = await signIn();
    const ahead = Math.floor(Date.now() / 1000) + 600; // This device's clock is behind.
    const content = {
      id: 'a',
      title: 'Dinner',
      items: [{ id: 'i1', name: 'Flour', quantity: '', futureItem: 1 }],
      recipeLinks: ['30023:p:bread'],
      futureList: { keep: true },
      updatedAt: ahead - 50
    };
    relay.events = [record('grocery-a', ahead, JSON.stringify(content))];
    await groceryStore.load();

    groceryStore.toggleItem('a', 'i1');
    await groceryStore.saveNow();
    const first = saved(relay);
    const body = JSON.parse(first.content);
    expect(body).toMatchObject({ futureList: { keep: true }, recipeLinks: ['30023:p:bread'] });
    expect(body.items[0]).toMatchObject({ checked: true, futureItem: 1 });
    expect(first.tags).toContainEqual(['a', '30023:p:bread']);
    expect([first.created_at, body.updatedAt]).toEqual([ahead + 1, ahead + 1]);

    // A second save in the same second still replaces the first.
    groceryStore.toggleItem('a', 'i1');
    await groceryStore.saveNow();
    expect(saved(relay).created_at).toBe(ahead + 2);

    // Deleting covers that save too.
    expect(await groceryStore.deleteLists(['a'])).toEqual({ deleted: true });
    expect([saved(relay).kind, saved(relay).created_at]).toEqual([5, ahead + 2]);
  });

  it("makes an item whose amount was edited the cook's own", async () => {
    const [relay] = await signIn();
    const item = {
      id: 'i1',
      name: 'Flour',
      quantity: '2 cups',
      unit: 'cup',
      normalizedName: 'flour',
      origin: 'recipe',
      recipeId: '30023:p:bread',
      sources: [{ recipeId: '30023:p:bread', occurrenceId: 'mon:dinner', quantity: '2 cups' }]
    };
    relay.events = [
      record('grocery-b', T0, JSON.stringify({ id: 'b', title: 'B', items: [item] }))
    ];
    await groceryStore.load();
    groceryStore.updateItem('b', 'i1', { quantity: '5 cups' });
    await groceryStore.saveNow();
    const [after] = JSON.parse(saved(relay).content).items;
    expect(after).toMatchObject({
      quantity: '5 cups',
      origin: 'manual',
      recipeId: '30023:p:bread'
    });
    for (const key of ['sources', 'unit', 'normalizedName']) expect(after).not.toHaveProperty(key);
  });
});

describe('the read Dinner changes makes before saving', () => {
  const read = async () => {
    let result: Awaited<ReturnType<typeof readCurrentGroceryLists>> = null;
    await withoutWaiting(async () => (result = await readCurrentGroceryLists()));
    return (result as any)?.lists.map((l: any) => [l.list.id, l.createdAt]) ?? null;
  };

  it('finds a list older than the newest 500 records', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('week', T0), ...others(520, T0 + 100)];
    expect(await read()).toEqual([['week', T0]]);
    // Over 500 signed records: slow on a busy machine.
  }, 30000);

  it("can't be confirmed when a connected relay goes quiet, though a load can", async () => {
    const [one, two] = await signIn(2);
    one.events = others(3, T0);
    two.silent = true;
    expect(await read()).toBe(null);
    await withoutWaiting(() => groceryStore.load());
    expect(state().loadFailed).toBe(false);
  });

  it('waits for a slow relay', async () => {
    const [one, slow] = await signIn(2);
    one.events = [listEvent('week', T0)];
    slow.events = [listEvent('week', T0 + 9)];
    slow.slow = true;
    expect(await read()).toEqual([['week', T0 + 9]]);
  });

  it("doesn't need a relay that can't be reached", async () => {
    const [one, two] = await signIn(2);
    one.events = [listEvent('week', T0)];
    two.close();
    await vi.waitFor(() => expect(client.pool.connectedRelays()).toHaveLength(1));
    expect(await read()).toEqual([['week', T0]]);
  });
});

describe('a list Dinner changes put in place', () => {
  const list = async (title: string) => {
    const relay = relays[0];
    relay.events = [listEvent('a', T0 + 5, title)];
    const result = await readCurrentGroceryLists();
    return result!.lists[0].list;
  };

  it('stays when relays still send the version before it', async () => {
    const [relay] = await signIn();
    const checked = await list('checked');
    relay.events = [listEvent('a', T0, 'before')];
    await groceryStore.load();
    // Dated by its event: the list itself may carry an older date.
    groceryStore.adopt({ ...checked, updatedAt: T0 - 5 }, T0 + 5);
    await groceryStore.load();
    expect(state().lists[0].title).toBe('checked');
  });

  it('stays when a load that started earlier finds nothing', async () => {
    const [relay] = await signIn();
    const checked = await list('checked');
    await groceryStore.load();
    relay.events = others(1, T0);
    const loading = groceryStore.load();
    groceryStore.adopt(checked, T0 + 5);
    await loading;
    expect(ids()).toEqual(['a']);
  });

  it('gives way to a newer version', async () => {
    const [relay] = await signIn();
    groceryStore.adopt(await list('checked'), T0 + 5);
    relay.events = [listEvent('a', T0 + 6, 'newer')];
    await groceryStore.load();
    expect(state().lists[0].title).toBe('newer');
  });
});

describe('a list that cannot be unlocked', () => {
  const WEEK = '2026-W52';
  const OTHER_WEEK = '2026-W53';
  const lockedEvent = (id: string, createdAt: number) =>
    record(`grocery-${id}`, createdAt, 'LOCKED');
  const weekEvent = (id: string, createdAt: number) =>
    record(
      `grocery-${id}`,
      createdAt,
      JSON.stringify({
        id,
        title: id,
        items: [],
        sourceWeekId: WEEK,
        createdAt,
        updatedAt: createdAt
      })
    );
  const snapshot = {
    sourceWeekId: WEEK,
    toBuy: [],
    inPantry: [],
    recipeLinks: [],
    stats: { planned: 0, toBuy: 0, pantryCovered: 0 }
  } as any;
  /** What tapping Add Week does, as far as lists go. */
  const addWeek = async (weekId = WEEK, again?: AskAgain) => {
    await groceryStore.readyForWeek(weekId, again);
    return groceryStore.applyOrCreateWeekList(weekId, { ...snapshot, sourceWeekId: weekId });
  };
  const blocked = async (weekId = WEEK, again?: AskAgain) => {
    const error = await addWeek(weekId, again).catch((e) => e);
    expect(error).toBeInstanceOf(LockedListError);
  };
  /** Try again, in the notice that Add Week was blocked by. */
  const stillBlocked = () => blocked(WEEK, askAgain());
  const dTags = (relay: TestRelay) => relay.events.map((e) => e.tags[0][1]).sort();

  it('is not the same as having no lists', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('a', T0)];
    await groceryStore.load();
    expect(state()).toMatchObject({
      lists: [],
      locked: ['a'],
      lockedWhy: 'list',
      loadFailed: true
    });
  });

  it('shows the ones it could unlock, and keeps one already on screen', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0), listEvent('b', T0)];
    await groceryStore.load();
    relay.events = [listEvent('a', T0), lockedEvent('b', T0 + 5), lockedEvent('c', T0)];
    await groceryStore.load();
    expect(ids()).toEqual(['a', 'b']);
    expect(state()).toMatchObject({ locked: ['c'], loadFailed: true });
  });

  it('does not let an edit replace a newer version, until that one is unlocked', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('a', T0)];
    await groceryStore.load();
    relay.events = [lockedEvent('a', T0 + 5)];
    await groceryStore.load();
    groceryStore.updateList('a', { title: 'edited' });
    await groceryStore.saveNow();
    expect(notice('a')).toEqual({ why: 'locked' });
    expect(relay.events).toHaveLength(1);

    await groceryStore.retrySave('a', askAgain());
    expect(notice('a')).toEqual({ why: 'locked' });
    expect(relay.events).toHaveLength(1);

    relay.events = [listEvent('a', T0 + 5)];
    await groceryStore.retrySave('a', askAgain());
    expect(notice('a')).toBeUndefined();
    expect(relay.events).toHaveLength(2);
    expect(JSON.parse(relay.events[1].content).title).toBe('edited');
  });

  it('Add Week updates the week it found, even with another list locked', async () => {
    const [relay] = await signIn();
    relay.events = [weekEvent('mine', T0), lockedEvent('x', T0)];
    await groceryStore.load();
    expect((await addWeek()).id).toBe('mine');
    expect(state().lists).toHaveLength(1);
  });

  it('Add Week waits when none was found, and makes no second list', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    await groceryStore.load();
    await blocked();
    expect(dTags(relay)).toEqual(['grocery-x']);

    // Unlocked on the next try: it was this week's list all along.
    relay.events = [weekEvent('x', T0)];
    expect((await addWeek()).id).toBe('x');
    expect(state()).toMatchObject({ locked: [], loadFailed: false });
  });

  it('offers to continue only after trying again has failed', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    await groceryStore.load();
    await blocked();
    expect(state().canSkipLocked).toBe(false);
    groceryStore.continueWithoutLocked('new-list', WEEK);
    // Loading again by itself isn't trying again, however often it happens.
    await blocked();
    await groceryStore.load();
    expect(state().canSkipLocked).toBe(false);
    // Nor is trying one list on its own page.
    await groceryStore.load({ again: askAgain(), listId: 'x' });
    expect(state().canSkipLocked).toBe(false);
    await stillBlocked();
    expect(state().canSkipLocked).toBe(true);

    groceryStore.continueWithoutLocked('new-list', WEEK);
    const made = await addWeek();
    expect(dTags(relay)).toEqual([`grocery-${made.id}`, 'grocery-x'].sort());
    expect(relay.events.find((e) => e.tags[0][1] === 'grocery-x')!.content).toBe('LOCKED');
    // It's still missing, and the choice was for that week only.
    expect(state()).toMatchObject({ locked: ['x'], loadFailed: true });
    await blocked(OTHER_WEEK);
  });

  it('Try again on one list asks about that one, first, and not about the others', async () => {
    const [relay] = await signIn();
    relay.events = [record('grocery-x', T0 + 5, 'LOCKED x'), record('grocery-y', T0, 'LOCKED y')];
    const again = askAgain();
    h.decrypts = [];
    await groceryStore.load({ again, listId: 'y' });
    expect(h.decrypts).toEqual([
      ['LOCKED y', { again }],
      ['LOCKED x', { alongside: again }]
    ]);
    h.decrypts = [];
    await groceryStore.load({ again });
    expect(h.decrypts.map((call: unknown[]) => call[1])).toEqual([{ again }, { again }]);
  });

  it('Try again during another load asks once that load has finished', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    h.decrypts = [];
    dinnerChangesFlag.set(true); // where a load joins the one under way
    const again = askAgain();
    const background = groceryStore.load();
    await groceryStore.load({ again });
    await background;
    dinnerChangesFlag.set(false);
    expect(h.decrypts.map((call: unknown[]) => call[1])).toEqual([undefined, { again }]);
  });

  it('does not offer it when a decline elsewhere ended the try before it asked', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    await groceryStore.load();
    const again = askAgain();
    noteDecline();
    await blocked(WEEK, again);
    expect(state().canSkipLocked).toBe(false);
  });

  it('never offers it while the signer is not connected', async () => {
    const [relay] = await signIn();
    relay.events = [weekEvent('x', T0)];
    h.connected = false;
    await groceryStore.load();
    expect(state()).toMatchObject({ lockedWhy: 'signer', initialized: false, loadFailed: true });
    for (let i = 0; i < 3; i++) {
      await expect(addWeek(WEEK, askAgain())).rejects.toThrow();
      expect(state().canSkipLocked).toBe(false);
    }
    h.connected = true;
    expect((await addWeek()).id).toBe('x');
  });

  it('withdraws it when the signer disconnects', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    await groceryStore.load();
    await blocked();
    await stillBlocked();
    expect(state().canSkipLocked).toBe(true);
    h.connected = false;
    await groceryStore.load();
    expect(state()).toMatchObject({ canSkipLocked: false, lockedWhy: 'signer' });
  });

  it('never offers it when relays do not answer', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    await groceryStore.load();
    await blocked();
    await stillBlocked();
    relay.silent = true;
    await withoutWaiting(() => groceryStore.load());
    expect(state()).toMatchObject({ canSkipLocked: false, lockedWhy: null, locked: ['x'] });
    groceryStore.continueWithoutLocked('new-list', WEEK);
    expect(groceryStore.mayBeLocked(WEEK)).toBe(true);
  });

  it('forgets the choice when a different list is locked, or another account signs in', async () => {
    const [relay] = await signIn();
    relay.events = [lockedEvent('x', T0)];
    const choose = async () => {
      await groceryStore.load();
      await blocked();
      await stillBlocked();
      groceryStore.continueWithoutLocked('new-list', WEEK);
      expect(groceryStore.mayBeLocked(WEEK)).toBe(false);
    };
    await choose();
    // The same one again: the choice holds.
    await groceryStore.load();
    expect(groceryStore.mayBeLocked(WEEK)).toBe(false);
    relay.events.push(lockedEvent('y', T0));
    await groceryStore.load();
    expect(groceryStore.mayBeLocked(WEEK)).toBe(true);
    expect(state().canSkipLocked).toBe(false);

    relay.events = [lockedEvent('x', T0)];
    await choose();
    setPubkey('b'.repeat(64));
    setPubkey(me);
    await groceryStore.load();
    expect(groceryStore.mayBeLocked(WEEK)).toBe(true);
  });
});

describe('deleting lists', () => {
  const deletions = (relay: TestRelay) => relay.events.filter((e) => e.kind === 5);
  const party = (at: number, title = 'Party') => listEvent('party', at, title);
  const shop = (at: number, title = 'Weekly shop') => listEvent('shop', at, title);
  const lockedParty = (at: number) => record('grocery-party', at, 'LOCKED');
  /** Both lists are on screen. */
  async function signInWithLists(count = 1, first = party(T0)) {
    const all = await signIn(count);
    for (const relay of all) relay.events = [first, shop(T0 + 50)];
    await groceryStore.load();
    expect(ids()).toEqual(['party', 'shop']);
    return all;
  }
  async function stopped(listIds = ['party', 'shop'], retry?: AskAgain) {
    const last = attempt;
    attempt = await groceryStore.deleteLists(
      listIds,
      retry && last && !last.deleted ? { confirmed: last.confirmed, again: retry } : undefined
    );
    return attempt.deleted ? 'deleted' : attempt.stopped;
  }
  let attempt: Awaited<ReturnType<typeof groceryStore.deleteLists>> | undefined;
  beforeEach(() => (attempt = undefined));

  it('signs once, dated at the newest version on screen among them, not now', async () => {
    const [relay] = await signInWithLists();
    expect(await stopped()).toBe('deleted');
    const [deletion, ...rest] = deletions(relay);
    expect(rest).toEqual([]);
    expect(deletion.created_at).toBe(T0 + 50);
    expect(deletion.tags).toEqual([
      ['a', `30078:${me}:grocery-party`],
      ['a', `30078:${me}:grocery-shop`]
    ]);
    expect(ids()).toEqual([]);
  });

  it('one was changed somewhere else: deletes none, and shows the latest', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(party(T0 + 100, 'Big party'));
    // The name now on screen, so the cook can find it.
    expect(await stopped()).toEqual({ why: 'lists', newer: ['Big party'], locked: [] });
    expect(deletions(relay)).toEqual([]);
    expect(ids()).toEqual(['party', 'shop']);
    expect(state().lists[0].title).toBe('Big party');
    // A fresh tap is about the version now on screen.
    expect(await stopped()).toBe('deleted');
    expect(deletions(relay)[0].created_at).toBe(T0 + 100);
  });

  it('with the same date, the lowest id is newer', async () => {
    const [newer, here] = byId([party(T0, 'One'), party(T0, 'Two')]);
    const [relay] = await signInWithLists(1, here);
    relay.events = [relay.events[1], newer];
    expect(await stopped(['party'])).toMatchObject({ newer: [JSON.parse(newer.content).title] });
  });

  it('an older version on a slow relay changes nothing', async () => {
    const [relay] = await signInWithLists();
    relay.events = [party(T0 - 100, 'Old'), shop(T0 + 50)];
    expect(await stopped()).toBe('deleted');
  });

  it('locked: Try again asks the signer, then shows what it unlocked', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(lockedParty(T0 + 100));
    h.decrypts = [];
    expect(await stopped()).toEqual({ why: 'lists', newer: [], locked: ['Party'] });
    expect(h.decrypts.map((call: (typeof h.decrypts)[number]) => call[1]?.again)).toEqual([
      undefined
    ]);
    h.decrypts = [];
    const tap = askAgain();
    expect(await stopped([], tap)).toMatchObject({ locked: ['Party'] });
    expect(h.decrypts.map((call: (typeof h.decrypts)[number]) => call[1]?.again)).toEqual([tap]);
    relay.events = [party(T0 + 100, 'Big party'), shop(T0 + 50)];
    expect(await stopped([], askAgain())).toMatchObject({ newer: ['Big party'], locked: [] });
    expect(deletions(relay)).toEqual([]);
  });

  it('two reasons at once', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(lockedParty(T0 + 100), shop(T0 + 100, 'Shop'));
    expect(await stopped()).toEqual({ why: 'lists', newer: ['Shop'], locked: ['Party'] });
  });

  it('one no longer on screen keeps the name it had when it was chosen', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(party(T0 + 100, 'Big party'));
    const load = groceryStore.load.bind(groceryStore);
    vi.spyOn(groceryStore, 'load').mockImplementationOnce(async () => {
      // Deleted on the other device, just after the check.
      relay.events = [shop(T0 + 50)];
      await load();
    });
    expect(await stopped()).toMatchObject({ newer: ['Party'] });
    expect(ids()).toEqual(['shop']);
  });

  it('the same after Try again', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(lockedParty(T0 + 100));
    await stopped();
    relay.events = [shop(T0 + 50)];
    await groceryStore.load();
    expect(ids()).toEqual(['shop']);
    relay.events.push(lockedParty(T0 + 100));
    expect(await stopped([], askAgain())).toMatchObject({ locked: ['Party'] });
  });

  it('Try again deletes only what was confirmed, even if a newer one is on screen by then', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(lockedParty(T0 + 100));
    await stopped();
    relay.events = [party(T0 + 100, 'Big party'), shop(T0 + 50)];
    await groceryStore.load();
    expect(state().lists[0].title).toBe('Big party');
    expect(await stopped([], askAgain())).toMatchObject({ newer: ['Big party'] });
    expect(deletions(relay)).toEqual([]);
  });

  it('too few relays answer: deletes nothing, then Try again works', async () => {
    const [a, b, c] = await signInWithLists(3);
    for (const relay of [a, b, c]) relay.silent = true;
    await withoutWaiting(async () => expect(await stopped()).toEqual({ why: 'unchecked' }));
    await withoutWaiting(async () =>
      expect(await stopped([], askAgain())).toEqual({ why: 'unchecked' })
    );
    expect(ids()).toEqual(['party', 'shop']);
    for (const relay of [a, b, c]) relay.silent = false;
    expect(await stopped([], askAgain())).toBe('deleted');
  }, 20000);

  it('a relay that never answers stops only the first try', async () => {
    const [a, , c] = await signInWithLists(3);
    c.silent = true;
    await withoutWaiting(async () =>
      expect(await stopped(['party'])).toEqual({ why: 'unchecked' })
    );
    await withoutWaiting(async () => expect(await stopped([], askAgain())).toBe('deleted'));
    expect(deletions(a)).toHaveLength(1);
    await withoutWaiting(async () => expect(await stopped(['shop'])).toBe('deleted'));
  }, 20000);

  it('an unsaved edit is kept and still saved when the delete stops', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('shop', { notes: 'mine' });
    relay.events.push(party(T0 + 100));
    expect(await stopped()).toMatchObject({ newer: ['Party'] });
    await groceryStore.saveNow();
    expect(JSON.parse(saved(relay).content)).toMatchObject({ id: 'shop', notes: 'mine' });
  });

  it("an edit isn't saved over a locked version the delete found", async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    relay.events.push(lockedParty(T0 + 100));
    await stopped();
    // Its relay goes quiet about it before the save.
    relay.events.pop();
    const count = relay.events.length;
    await groceryStore.saveNow();
    expect(relay.events).toHaveLength(count);
    expect(notice('party')).toEqual({ why: 'locked' });
  });

  it('an edit not yet saved is never saved after the delete', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    expect(await stopped(['party'])).toBe('deleted');
    await groceryStore.saveNow();
    expect(relay.events.filter((e) => e.kind === 30078)).toHaveLength(2);
  });

  it('a save of our own is not "changed somewhere else", and is deleted too', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    await groceryStore.saveNow();
    const own = saved(relay);
    expect(await stopped()).toBe('deleted');
    expect(deletions(relay)[0].created_at).toBe(own.created_at);
  });

  it('the same when that save looked like it failed', async () => {
    const [relay] = await signInWithLists();
    relay.refuses = true;
    groceryStore.updateList('party', { notes: 'mine' });
    const sign = vi.spyOn(client.signer!, 'sign');
    await groceryStore.saveNow();
    const event = sign.mock.calls[0][0] as unknown as StoredEvent;
    relay.refuses = false;
    // It had arrived after all.
    relay.events.push(
      finalizeEvent(
        { kind: 30078, created_at: event.created_at, tags: event.tags, content: event.content },
        secret
      )
    );
    expect(await stopped()).toBe('deleted');
    expect(deletions(relay)[0].created_at).toBe(event.created_at);
  });

  it('only the chosen lists are checked', async () => {
    const [relay] = await signInWithLists();
    relay.events.push(shop(T0 + 100));
    expect(await stopped(['party'])).toBe('deleted');
  });

  it('a save does not start while the signer asks about the delete', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    const sign = client.signer!.sign.bind(client.signer);
    vi.spyOn(client.signer!, 'sign').mockImplementationOnce(
      async (event: Parameters<typeof sign>[0]) => {
        await new Promise((resolve) => setTimeout(resolve, 2300));
        return sign(event);
      }
    );
    expect(await stopped(['party'])).toBe('deleted');
    expect(relay.events.filter((e) => e.kind === 30078)).toHaveLength(2);
  });

  it('an edit made while the signer asks about the delete is not saved then', async () => {
    const [relay] = await signInWithLists();
    const sign = client.signer!.sign.bind(client.signer);
    const asks = vi
      .spyOn(client.signer!, 'sign')
      .mockImplementationOnce(async (event: Parameters<typeof sign>[0]) => {
        groceryStore.updateList('party', { notes: 'mine' });
        await groceryStore.saveNow();
        return sign(event);
      });
    expect(await stopped(['party'])).toBe('deleted');
    expect(asks).toHaveBeenCalledTimes(1);
    expect(relay.events.filter((e) => e.kind === 30078)).toHaveLength(2);
  });

  it('waits for a save already under way, and deletes that too', async () => {
    const [relay] = await signInWithLists();
    const sign = client.signer!.sign.bind(client.signer);
    let approve!: () => void;
    const approved = new Promise<void>((resolve) => (approve = resolve));
    vi.spyOn(client.signer!, 'sign').mockImplementationOnce(
      async (event: Parameters<typeof sign>[0]) => {
        await approved;
        return sign(event);
      }
    );
    groceryStore.updateList('party', { notes: 'mine' });
    const saving = groceryStore.saveNow();
    const deleting = stopped(['party']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    approve();
    await saving;
    expect(await deleting).toBe('deleted');
    const own = relay.events.filter((e) => e.kind === 30078).at(-1)!;
    expect(own.created_at).toBeGreaterThan(T0 + 50);
    expect(deletions(relay)[0].created_at).toBe(own.created_at);
  });

  it('a newer version loaded while a save waits for the signer has not been confirmed', async () => {
    const [relay] = await signInWithLists();
    const sign = client.signer!.sign.bind(client.signer);
    let approve!: () => void;
    const approved = new Promise<void>((resolve) => (approve = resolve));
    vi.spyOn(client.signer!, 'sign').mockImplementationOnce(
      async (event: Parameters<typeof sign>[0]) => {
        await approved;
        return sign(event);
      }
    );
    groceryStore.updateList('party', { notes: 'mine' });
    const saving = groceryStore.saveNow();
    const deleting = stopped();
    relay.events.push(shop(T0 + 100, 'Big shop'));
    await groceryStore.load();
    expect(state().lists.map((l: { title: string }) => l.title)).toContain('Big shop');
    approve();
    await saving;
    expect(await deleting).toEqual({ why: 'lists', newer: ['Big shop'], locked: [] });
    expect(deletions(relay)).toEqual([]);
  });

  it('an older save of someone else, after one of ours, is not newer', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    await groceryStore.saveNow();
    relay.events = [party(T0 + 100), shop(T0 + 50)];
    expect(await stopped()).toBe('deleted');
  });

  it('a newer version that a load put under an unsaved edit has been seen', async () => {
    const [relay] = await signInWithLists();
    // A list no other test has saved: the last save of each is remembered.
    relay.events.push(listEvent('seen', T0));
    await groceryStore.load();
    groceryStore.updateList('seen', { notes: 'mine' });
    relay.events.push(listEvent('seen', T0 + 100));
    await groceryStore.load();
    expect(await stopped(['seen'])).toBe('deleted');
    expect(deletions(relay)[0].created_at).toBe(T0 + 100);
  });

  it('one Dinner changes put on screen can be deleted', async () => {
    const [relay] = await signIn();
    relay.events = [listEvent('dinner', T0)];
    await groceryStore.load();
    relay.events.push(listEvent('dinner', T0 + 100));
    groceryStore.adopt(state().lists[0], T0 + 100);
    expect(await stopped(['dinner'])).toBe('deleted');
    expect(deletions(relay)[0].created_at).toBe(T0 + 100);
  });

  it('shows the latest even when a load that missed it was under way', async () => {
    const [relay] = await signInWithLists();
    (dinnerChangesFlag as unknown as { set(v: boolean): void }).set(true);
    try {
      relay.slow = true;
      const loading = groceryStore.load();
      await new Promise((resolve) => setTimeout(resolve, 100));
      relay.slow = false;
      relay.events.push(party(T0 + 100, 'Big party'));
      expect(await stopped(['party'])).toMatchObject({ newer: ['Big party'] });
      expect(state().lists.map((l: { title: string }) => l.title)).toContain('Big party');
      await loading;
    } finally {
      (dinnerChangesFlag as unknown as { set(v: boolean): void }).set(false);
    }
  }, 15000);

  it('another sign-in forgets which relays were skipped', async () => {
    const [, , c] = await signInWithLists(3);
    c.silent = true;
    await withoutWaiting(async () => void (await stopped(['party'])));
    await withoutWaiting(async () => expect(await stopped([], askAgain())).toBe('deleted'));
    groceryStore.clear();
    await withoutWaiting(() => groceryStore.load());
    await withoutWaiting(async () => expect(await stopped(['shop'])).toEqual({ why: 'unchecked' }));
  }, 20000);

  it('a list that was never saved is just taken off the screen', async () => {
    const [relay] = await signIn();
    await groceryStore.load();
    const { signer } = client;
    client.signer = undefined;
    const { id } = await groceryStore.addList('New');
    client.signer = signer;
    expect(await stopped([id])).toBe('deleted');
    expect(relay.events).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it('a refused signature, or no relay taking it, keeps the lists', async () => {
    const [relay] = await signInWithLists();
    vi.spyOn(client.signer!, 'sign').mockRejectedValueOnce(new Error('User rejected'));
    expect(await stopped()).toEqual({ why: 'refused' });
    relay.refuses = true;
    expect(await stopped([], askAgain())).toEqual({ why: 'unconfirmed' });
    expect(ids()).toEqual(['party', 'shop']);
    relay.refuses = false;
    expect(await stopped([], askAgain())).toBe('deleted');
  });

  it('an account switch while the signer asks publishes nothing', async () => {
    const [relay] = await signInWithLists();
    const sign = client.signer!.sign.bind(client.signer);
    vi.spyOn(client.signer!, 'sign').mockImplementationOnce(
      async (event: Parameters<typeof sign>[0]) => {
        setPubkey('b'.repeat(64));
        return sign(event);
      }
    );
    expect(await stopped()).toEqual({ why: 'refused' });
    expect(deletions(relay)).toEqual([]);
  });
});

describe('saving looks for a newer version first', () => {
  const food = (name: string, more = {}) => ({
    id: name,
    name,
    quantity: '1',
    category: 'other',
    checked: false,
    addedAt: 1,
    origin: 'manual',
    ...more
  });
  const withFood = (at: number, items: object[], id = 'shop') =>
    record(`grocery-${id}`, at, JSON.stringify({ id, title: id, items, recipeLinks: [] }));
  const LOCKED = (at: number) => record('grocery-shop', at, 'LOCKED');
  const deletion = (at: number) =>
    finalizeEvent(
      { kind: 5, created_at: at, tags: [['a', `30078:${me}:grocery-shop`]], content: '' },
      secret
    );
  const saves = (relay: TestRelay) =>
    relay.events.filter((e) => e.kind === 30078 && !theirs.has(e.id));
  /** Saved by another device. */
  const theirs = new Set<string>();
  const elsewhere = (relay: TestRelay, ...events: StoredEvent[]) => {
    events.forEach((e) => theirs.add(e.id));
    relay.events.push(...events);
  };
  const names = (event: StoredEvent) =>
    JSON.parse(event.content).items.map((i: { name: string; checked: boolean }) =>
      i.checked ? `${i.name} ✓` : i.name
    );
  const onScreen = () =>
    state()
      .lists.find((l: { id: string }) => l.id === 'shop')
      ?.items.map((i: { name: string }) => i.name);
  const retry = () => groceryStore.retrySave('shop', askAgain());

  async function start(count = 1, first = withFood(T0, [food('Milk'), food('Rice')])) {
    const all = await signIn(count);
    for (const relay of all) elsewhere(relay, first);
    await groceryStore.load();
    return all;
  }
  const tickMilk = () => groceryStore.toggleItem('shop', 'Milk');
  /** Each time the signer is asked, before it answers. */
  function onSign(run: (time: number) => unknown) {
    const sign = client.signer!.sign.bind(client.signer);
    let times = 0;
    return vi
      .spyOn(client.signer!, 'sign')
      .mockImplementation(async (event: Parameters<typeof sign>[0]) => {
        await run(++times);
        return sign(event);
      });
  }

  it('puts the change on top of one saved somewhere else', async () => {
    const [relay] = await start();
    tickMilk();
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice'), food('Eggs')]));
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Rice', 'Eggs']]);
    expect(onScreen()).toEqual(['Milk', 'Rice', 'Eggs']);
    expect(notice('shop')).toBeUndefined();
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
  });

  it('a delete that stops, with an edit waiting: nothing from either is lost', async () => {
    const [relay] = await start();
    tickMilk();
    groceryStore.addItem('shop', 'Tea');
    elsewhere(
      relay,
      withFood(T0 + 9, [food('Milk'), food('Rice', { quantity: '5' }), food('Eggs')])
    );
    const result = await groceryStore.deleteLists(['shop']);
    expect(result).toMatchObject({ stopped: { newer: ['shop'] } });
    // The latest is on screen, under the edit, before it's saved.
    expect(onScreen()).toEqual(['Milk', 'Rice', 'Eggs', 'Tea']);
    await vi.waitFor(() => expect(saves(relay)).toHaveLength(1), 8000);
    expect(names(saves(relay)[0])).toEqual(['Milk ✓', 'Rice', 'Eggs', 'Tea']);
    expect(JSON.parse(saves(relay)[0].content).items[1].quantity).toBe('5');
    expect(relay.events.filter((e) => e.kind === 5)).toEqual([]);
  }, 15000);

  it('saves nothing when the newer version already has the change', async () => {
    const [relay] = await start();
    tickMilk();
    elsewhere(relay, withFood(T0 + 9, [food('Milk', { checked: true }), food('Rice')]));
    await groceryStore.saveNow();
    expect(saves(relay)).toEqual([]);
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
  });

  it('a locked version stops it, even once its relay goes quiet about it', async () => {
    const [relay] = await start();
    tickMilk();
    elsewhere(relay, LOCKED(T0 + 9));
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'locked' });
    relay.events.pop();
    await retry();
    expect(notice('shop')).toEqual({ why: 'locked' });
    expect(saves(relay)).toEqual([]);
    const tap = askAgain();
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Eggs')]));
    h.decrypts = [];
    await groceryStore.retrySave('shop', tap);
    expect(h.decrypts[0][1]).toEqual({ again: tap });
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Eggs']]);
  });

  it('a locked version with the same date counts as newer when its id is lower', async () => {
    // The lowest of 20 against the highest of 20: the wrong way round once in 100 billion runs.
    const twenty = [...Array(20).keys()];
    const [locked] = byId(twenty.map((i) => record('grocery-shop', T0, `LOCKED ${i}`)));
    const here = byId(twenty.map((i) => withFood(T0, [food('Milk'), food(`Rice ${i}`)]))).at(-1)!;
    expect(locked.id < here.id).toBe(true);
    const [relay] = await start(1, here);
    relay.events = [];
    elsewhere(relay, locked);
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'locked' });
    expect(saves(relay)).toEqual([]);
  });

  it('a locked version seen by a load stops the next save too', async () => {
    const [relay] = await start();
    elsewhere(relay, LOCKED(T0 + 9));
    await groceryStore.load();
    relay.events.pop();
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'locked' });
    expect(saves(relay)).toEqual([]);
  });

  it('too few relays answer: kept, and saved by the next load that finds them', async () => {
    const [relay] = await start();
    relay.silent = true;
    tickMilk();
    await withoutWaiting(() => groceryStore.saveNow());
    expect(notice('shop')).toEqual({ why: 'unconfirmed' });
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(true);
    relay.silent = false;
    await groceryStore.load();
    await vi.waitFor(() => expect(saves(relay)).toHaveLength(1), 8000);
    await vi.waitFor(() => expect(notice('shop')).toBeUndefined());
  }, 20000);

  it('no relay takes the save: kept', async () => {
    const [relay] = await start();
    relay.refuses = true;
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'unconfirmed' });
    relay.refuses = false;
    await retry();
    expect(saves(relay)).toHaveLength(1);
  });

  it('a relay that never answers stops only the first save', async () => {
    const [relay, , quiet] = await start(3);
    quiet.silent = true;
    tickMilk();
    await withoutWaiting(() => groceryStore.saveNow());
    expect(notice('shop')).toEqual({ why: 'unconfirmed' });
    await withoutWaiting(retry);
    expect(notice('shop')).toBeUndefined();
    expect(saves(relay)).toHaveLength(1);
  }, 20000);

  it('the signer refuses: kept, and not asked again until the cook acts', async () => {
    const [relay] = await start();
    const sign = onSign((time) => {
      if (time === 1) throw new Error('User rejected the request');
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'refused' });
    await groceryStore.load();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(sign).toHaveBeenCalledTimes(1);
    await retry();
    expect(saves(relay)).toHaveLength(1);
    expect(notice('shop')).toBeUndefined();
  }, 15000);

  it('changed while the signer was asking: drops that save and asks once more', async () => {
    const [relay] = await start();
    let whileAsking;
    onSign((time) => {
      if (time === 1) {
        elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice'), food('Eggs')]));
      } else whileAsking = notice('shop');
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(whileAsking).toEqual({ signingAgain: true });
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Rice', 'Eggs']]);
    expect(notice('shop')).toBeUndefined();
  });

  it('changed twice: stops, then Try again', async () => {
    const [relay] = await start();
    const sign = onSign((time) => {
      if (time <= 2) elsewhere(relay, withFood(T0 + time, [food('Milk'), food(`Eggs ${time}`)]));
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'changed' });
    expect([saves(relay).length, sign.mock.calls.length]).toEqual([0, 2]);
    await retry();
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Eggs 2']]);
  });

  it('locked while the signer was asking: not saved over', async () => {
    const [relay] = await start();
    onSign(() => elsewhere(relay, LOCKED(T0 + 9)));
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'locked' });
    expect(saves(relay)).toEqual([]);
  });

  it('an edit made during a save is saved after it', async () => {
    const [relay] = await start();
    onSign((time) => {
      if (time === 1) groceryStore.addItem('shop', 'Tea');
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([
      ['Milk ✓', 'Rice'],
      ['Milk ✓', 'Rice', 'Tea']
    ]);
  });

  it('a load during the signing finds a newer version: not saved over', async () => {
    const [relay] = await start();
    onSign(async (time) => {
      if (time > 1) return;
      elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice'), food('Eggs')]));
      await groceryStore.load();
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Rice', 'Eggs']]);
  });

  it('Try again during a save does not start another', async () => {
    const [relay] = await start();
    const sign = onSign((time) => {
      if (time === 1) void retry();
    });
    tickMilk();
    await groceryStore.saveNow();
    await groceryStore.saveNow();
    expect([saves(relay).length, sign.mock.calls.length]).toEqual([1, 1]);
  });

  it('later changes are measured from the last save', async () => {
    const [relay] = await start();
    groceryStore.addItem('shop', 'Tea');
    await groceryStore.saveNow();
    const at = saves(relay)[0].created_at;
    elsewhere(relay, withFood(at + 1, [food('Milk'), food('Rice')]));
    tickMilk();
    await groceryStore.saveNow();
    expect(names(saves(relay).at(-1)!)).toEqual(['Milk ✓', 'Rice']);
  });

  it('a save that only looked like it failed is what later changes are measured from', async () => {
    const [relay] = await start();
    relay.refuses = true;
    const sign = onSign(() => {});
    groceryStore.addItem('shop', 'Tea');
    await groceryStore.saveNow();
    const event = sign.mock.calls[0][0] as unknown as StoredEvent;
    const sentSave = finalizeEvent(
      { kind: 30078, created_at: event.created_at, tags: event.tags, content: event.content },
      secret
    );
    relay.refuses = false;
    const tea = JSON.parse(sentSave.content).items[2];
    // Another device got that save, and added to it.
    elsewhere(
      relay,
      withFood(event.created_at + 1, [food('Milk'), food('Rice'), tea, food('Oil')])
    );
    groceryStore.removeItem('shop', tea.id);
    await groceryStore.saveNow();
    expect(names(saves(relay).at(-1)!)).toEqual(['Milk', 'Rice', 'Oil']);
  });

  it('two saves that looked like they failed, and the first was added to: nothing is lost', async () => {
    const [relay] = await start();
    relay.refuses = true;
    const sign = onSign(() => {});
    for (const name of ['Eggs', 'Tea']) {
      groceryStore.addItem('shop', name);
      await groceryStore.saveNow();
    }
    const [first, second] = [0, 1].map((i) => sign.mock.calls[i][0] as unknown as StoredEvent);
    const eggs = JSON.parse(first.content).items;
    relay.refuses = false;
    // Another device got the first one, and added to it.
    elsewhere(relay, withFood(second.created_at + 1, [...eggs, food('Bread')]));
    await retry();
    const all = ['Milk', 'Rice', 'Eggs', 'Bread', 'Tea'];
    expect(names(saves(relay).at(-1)!)).toEqual(all);
    expect(onScreen()).toEqual(all);
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
  });

  it('an earlier save that went through does not bring back what was removed since', async () => {
    const [relay] = await start();
    groceryStore.addItem('shop', 'Eggs');
    await groceryStore.saveNow();
    const { created_at: at, content } = saves(relay)[0];
    const [milk, ...rest] = JSON.parse(content).items;
    elsewhere(relay, withFood(at + 1, [milk, ...rest, food('Bread')]));
    await groceryStore.load();
    groceryStore.removeItem('shop', 'Bread');
    elsewhere(relay, withFood(at + 2, [{ ...milk, checked: true }, ...rest, food('Bread')]));
    await groceryStore.saveNow();
    expect(names(saves(relay).at(-1)!)).toEqual(['Milk ✓', 'Rice', 'Eggs']);
  });

  it('an item removed here but changed there stays, and is named until dismissed', async () => {
    const [relay] = await start();
    groceryStore.removeItem('shop', 'Rice');
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice', { quantity: '3' })]));
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ kept: ['Rice'] });
    expect(onScreen()).toEqual(['Milk', 'Rice']);
    expect(saves(relay)).toEqual([]);
    groceryStore.dismissKept('shop');
    expect(notice('shop')).toBeUndefined();
    groceryStore.removeItem('shop', 'Rice');
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([['Milk']]);
  });

  it('that message goes with the next edit, and does not come back', async () => {
    const [relay] = await start();
    groceryStore.removeItem('shop', 'Rice');
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice', { quantity: '3' })]));
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ kept: ['Rice'] });
    tickMilk();
    expect(notice('shop')).toBeUndefined();
    await groceryStore.saveNow();
    expect(notice('shop')).toBeUndefined();
  });

  it('a load puts unsaved changes on top of a newer version', async () => {
    const [relay] = await start();
    tickMilk();
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Eggs')]));
    await groceryStore.load();
    expect(onScreen()).toEqual(['Milk', 'Eggs']);
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Eggs']]);
  });

  it('a load finds the save that looked like it failed: no longer called unsaved', async () => {
    const [relay] = await start();
    relay.refuses = true;
    const sign = onSign(() => {});
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toEqual({ why: 'unconfirmed' });
    const { created_at, tags, content } = sign.mock.calls[0][0] as unknown as StoredEvent;
    elsewhere(relay, finalizeEvent({ kind: 30078, created_at, tags, content }, secret));
    await groceryStore.load();
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
    expect(notice('shop')).toBeUndefined();
  });

  it('a load brings back an item removed here but changed there: named at once', async () => {
    const [relay] = await start();
    groceryStore.removeItem('shop', 'Rice');
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice', { quantity: '3' })]));
    await groceryStore.load();
    expect(onScreen()).toEqual(['Milk', 'Rice']);
    expect(notice('shop')).toEqual({ kept: ['Rice'] });
    // And not again after a later save.
    tickMilk();
    await groceryStore.saveNow();
    expect(notice('shop')).toBeUndefined();
    expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Rice']]);
  });

  it('measures changes from what Dinner changes put on screen', async () => {
    const [relay] = await start();
    elsewhere(relay, withFood(T0 + 5, [food('Milk'), food('Rice'), food('Cod')]));
    const { list } = (await readCurrentGroceryLists())!.lists[0];
    groceryStore.adopt(list, T0 + 5);
    groceryStore.removeItem('shop', 'Cod');
    elsewhere(relay, withFood(T0 + 9, [food('Milk'), food('Rice'), food('Cod'), food('Oil')]));
    await groceryStore.saveNow();
    expect(saves(relay).map(names)).toEqual([['Milk', 'Rice', 'Oil']]);
  });

  for (const when of ['the check', 'the signing'] as const) {
    it(`another account signs in during ${when}: nothing is saved or shown`, async () => {
      const [relay] = await start();
      tickMilk();
      if (when === 'the signing') onSign(() => setPubkey('b'.repeat(64)));
      const saving = groceryStore.saveNow();
      if (when === 'the check') setPubkey('b'.repeat(64));
      await saving;
      expect(saves(relay)).toEqual([]);
      expect(state()).toMatchObject({ lists: [], saving: false });
      expect(get(groceryStore.notices)).toEqual({});
    });
  }

  it('signing out and in again during the signing drops the edit', async () => {
    const [relay] = await start();
    onSign(async () => {
      groceryStore.clear();
      await groceryStore.load();
    });
    tickMilk();
    await groceryStore.saveNow();
    expect(onScreen()).toEqual(['Milk', 'Rice']);
    expect(saves(relay)).toEqual([]);
  });

  it('warns before the page closes only while something is unsaved', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    const warns = () => {
      const event = new Event('beforeunload', { cancelable: true });
      page.dispatchEvent(event);
      return event.defaultPrevented;
    };
    try {
      const [relay] = await start();
      expect(warns()).toBe(false);
      tickMilk();
      expect(warns()).toBe(true);
      // Asking also starts the save.
      await vi.waitFor(() => expect(saves(relay)).toHaveLength(1));
      await vi.waitFor(() => expect(warns()).toBe(false));
      // Nor once the list with the unsaved change is gone.
      relay.events = [deletion(Math.floor(Date.now() / 1000) + 600)];
      tickMilk();
      await groceryStore.saveNow();
      expect(warns()).toBe(true);
      groceryStore.removeDeleted('shop');
      expect(warns()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opening a week’s list is not an edit', async () => {
    await start();
    const week = { ...state().lists[0], sourceWeekId: '2026-W51' };
    groceryStore.adopt(week, T0);
    groceryStore.syncMealPlanSources('2026-W51', { days: {} } as never);
    expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
  });

  describe('a list no relay has', () => {
    it('new: saved at once, without waiting for a relay that never answers', async () => {
      const [relay, quiet] = await signIn(2);
      quiet.silent = true;
      const made = await groceryStore.addList('New');
      expect(saved(relay).tags[0]).toEqual(['d', `grocery-${made.id}`]);
      expect(notice(made.id)).toBeUndefined();
    });

    it('new, and every save failed: the next one just saves', async () => {
      const [relay] = await signIn();
      relay.refuses = true;
      const made = await groceryStore.addList('New');
      expect(notice(made.id)).toEqual({ why: 'unconfirmed' });
      relay.refuses = false;
      await groceryStore.retrySave(made.id, askAgain());
      expect(relay.events).toHaveLength(1);
      expect(notice(made.id)).toBeUndefined();
    });

    it('missing, with no deletion found: saved as usual', async () => {
      const [relay] = await start();
      relay.events = others(2, T0);
      tickMilk();
      await groceryStore.saveNow();
      expect(names(saved(relay))).toEqual(['Milk ✓', 'Rice']);
    });
  });

  describe('a list deleted on another device', () => {
    const DELETED = { why: 'deleted' };
    /** The cook has an unsaved tick, and the list was deleted `after` its version here. */
    async function startDeleted(after = 9) {
      const all = await start(2);
      for (const relay of all) relay.events = [deletion(T0 + after)];
      tickMilk();
      await groceryStore.saveNow();
      return all;
    }

    it('saves nothing, and keeps the changes until the cook chooses', async () => {
      const [relay] = await startDeleted();
      expect(notice('shop')).toEqual(DELETED);
      expect(relay.events).toHaveLength(1);
      groceryStore.addItem('shop', 'Tea');
      await groceryStore.saveNow();
      expect(notice('shop')).toEqual(DELETED);
      expect(onScreen()).toEqual(['Milk', 'Rice', 'Tea']);
      expect(relay.events).toHaveLength(1);
    });

    it('dated the same as the version here: deleted', async () => {
      await startDeleted(0);
      expect(notice('shop')).toEqual(DELETED);
    });

    it('one relay still has it: still deleted', async () => {
      const [one, two] = await start(2);
      one.events.push(deletion(T0 + 9));
      tickMilk();
      await groceryStore.saveNow();
      expect(notice('shop')).toEqual(DELETED);
      expect([saves(one), saves(two)]).toEqual([[], []]);
    });

    it('a version newer than the deletion: not deleted', async () => {
      const [one, two] = await start(2);
      one.events = [deletion(T0 + 5)];
      elsewhere(two, withFood(T0 + 9, [food('Milk'), food('Eggs')]));
      tickMilk();
      await groceryStore.saveNow();
      expect(saves(one).map(names)).toEqual([['Milk ✓', 'Eggs']]);
    });

    it('an old deletion of a list that was saved again: not deleted', async () => {
      const [one] = await start(2);
      one.events.push(deletion(T0 - 5));
      tickMilk();
      await groceryStore.saveNow();
      expect(saves(one)).toHaveLength(1);
    });

    it('an old deletion, and no relay has the list now: not deleted', async () => {
      const [relay] = await start();
      relay.events = [deletion(T0 - 5)];
      tickMilk();
      await groceryStore.saveNow();
      expect(saves(relay)).toHaveLength(1);
    });

    it('a deletion older than a locked version seen here: locked, not deleted', async () => {
      const [relay] = await start();
      elsewhere(relay, LOCKED(T0 + 9));
      await groceryStore.load();
      relay.events = [deletion(T0 + 5)];
      tickMilk();
      await groceryStore.saveNow();
      expect(notice('shop')).toEqual({ why: 'locked' });
    });

    it('a deletion of another list, or by someone else, does not count', async () => {
      const [relay] = await start();
      const other = generateSecretKey();
      const tags = [['a', `30078:${me}:grocery-shop`]];
      relay.events.push(
        finalizeEvent({ kind: 5, created_at: T0 + 9, tags, content: '' }, other),
        finalizeEvent(
          { kind: 5, created_at: T0 + 9, tags: [['a', `30078:${me}:grocery-x`]], content: '' },
          secret
        )
      );
      tickMilk();
      await groceryStore.saveNow();
      expect(saves(relay)).toHaveLength(1);
    });

    it('deleted while the signer was asking: not saved', async () => {
      const [relay] = await start();
      onSign(() => relay.events.push(deletion(T0 + 9)));
      tickMilk();
      await groceryStore.saveNow();
      expect(notice('shop')).toEqual(DELETED);
      expect(saves(relay)).toEqual([]);
    });

    it('too few relays answer: not saved, and not called deleted', async () => {
      const all = await start(2);
      for (const relay of all) relay.silent = true;
      tickMilk();
      await withoutWaiting(() => groceryStore.saveNow());
      expect(notice('shop')).toEqual({ why: 'unconfirmed' });
    });

    it('Remove it: takes it off this device and publishes nothing', async () => {
      const [relay] = await startDeleted();
      groceryStore.removeDeleted('shop');
      expect([ids(), notice('shop')]).toEqual([[], undefined]);
      await groceryStore.saveNow();
      expect(relay.events).toHaveLength(1);
      // A relay that missed the deletion can bring it back, without the old changes.
      elsewhere(relay, withFood(T0, [food('Milk')]));
      await groceryStore.load();
      expect(ids()).toEqual(['shop']);
      expect(groceryStore.hasUnsavedEdit('shop')).toBe(false);
    });

    it('Remove it does nothing to a list that was not deleted', async () => {
      await start();
      groceryStore.removeDeleted('shop');
      expect(ids()).toEqual(['shop']);
    });

    it('Keep this list: saves all of it, dated after the deletion', async () => {
      const ahead = Math.floor(Date.now() / 1000) + 600 - T0;
      const [relay] = await startDeleted(ahead);
      await groceryStore.keepDeleted('shop', askAgain());
      expect(names(saved(relay))).toEqual(['Milk ✓', 'Rice']);
      expect(saved(relay).created_at).toBe(T0 + ahead + 1);
      expect(notice('shop')).toBeUndefined();
      groceryStore.addItem('shop', 'Tea');
      await groceryStore.saveNow();
      expect(names(saved(relay))).toEqual(['Milk ✓', 'Rice', 'Tea']);
    });

    it('Keep this list, and it turns up after all: the changes go on top', async () => {
      const [relay] = await startDeleted();
      elsewhere(relay, withFood(T0 + 20, [food('Milk'), food('Eggs')]));
      await groceryStore.keepDeleted('shop', askAgain());
      expect(saves(relay).map(names)).toEqual([['Milk ✓', 'Eggs']]);
    });

    it('Keep this list, and it was deleted again since: asks again', async () => {
      const [relay] = await startDeleted();
      relay.events.push(deletion(T0 + 20));
      await groceryStore.keepDeleted('shop', askAgain());
      expect(notice('shop')).toEqual(DELETED);
      expect(saves(relay)).toEqual([]);
    });
  });
});
