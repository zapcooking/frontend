/**
 * Loading grocery lists (#1089): real NDK, store and service against small
 * in-process relays. Only sign-in, the relay list and encryption are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
// @ts-expect-error ws ships no types
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'net';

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
vi.mock('$lib/signerConnected', () => ({ isSignerConnected: () => h.connected }));

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { readCurrentGroceryLists } from '$lib/services/groceryService';
import { groceryStore, LockedListError } from './groceryStore';
import { askAgain, noteDecline, type AskAgain } from '$lib/askAgain';
import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';
import { NEWER_LOCKED } from '$lib/grocery/lockedCopy';

const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

type StoredEvent = ReturnType<typeof finalizeEvent>;

type Socket = { send(text: string): void; on(type: 'message', fn: (data: unknown) => void): void };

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
  private server = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  constructor() {
    this.server.on('connection', (socket: Socket) =>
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
      if (this.refuses) {
        socket.send(JSON.stringify(['OK', event.id, false, 'blocked: not allowed']));
        return;
      }
      this.events.push(event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      return;
    }
    if (type !== 'REQ') return;
    const found = this.events
      .filter((e) => !filter.kinds || filter.kinds.includes(e.kind))
      .filter((e) => filter.until === undefined || e.created_at <= filter.until)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, Math.min(filter.limit ?? this.cap, this.cap));
    const sendFound = () => {
      for (const event of found) socket.send(JSON.stringify(['EVENT', id, event]));
    };
    const finish = () => socket.send(JSON.stringify(['EOSE', id]));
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

const saved = (relay: TestRelay) => relay.events[relay.events.length - 1];
const state = () => get(groceryStore) as any;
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
    expect(state().error).toBe(NEWER_LOCKED);
    expect(relay.events).toHaveLength(1);

    await groceryStore.retryUnsaved('a');
    expect(state().error).toBe(NEWER_LOCKED);
    expect(relay.events).toHaveLength(1);

    relay.events = [listEvent('a', T0 + 5)];
    await groceryStore.retryUnsaved('a');
    expect(state().error).toBe(null);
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
  async function signInWithLists(count = 1) {
    const all = await signIn(count);
    for (const relay of all) relay.events = [party(T0), shop(T0 + 50)];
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
    const [relay] = await signInWithLists();
    const here = relay.events[0];
    let other = party(T0, 'Other 0');
    for (let i = 1; other.id >= here.id; i++) other = party(T0, `Other ${i}`);
    relay.events = [relay.events[1], other];
    expect(await stopped(['party'])).toMatchObject({ newer: [JSON.parse(other.content).title] });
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
    const count = relay.events.length;
    await groceryStore.saveNow();
    expect(relay.events).toHaveLength(count);
    expect(state().error).toBe(NEWER_LOCKED);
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

  it('a newer version behind an unsaved edit has not been seen, so it still stops', async () => {
    const [relay] = await signInWithLists();
    groceryStore.updateList('party', { notes: 'mine' });
    relay.events.push(party(T0 + 100));
    await groceryStore.load();
    expect(await stopped(['party'])).toMatchObject({ newer: ['Party'] });
    expect(await stopped(['party'])).toMatchObject({ newer: ['Party'] });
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
