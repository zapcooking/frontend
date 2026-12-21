/**
 * Two tabs of one account that save at the same moment (#1216), for the pantry,
 * grocery lists and the meal plan: real NDK, stores and services against a small
 * relay in memory. Each tab is its own copy of every module. Messages between tabs
 * go through the real `BroadcastChannel`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const h = vi.hoisted(() => ({
  writeRelays: [] as string[],
  /** What the signer does when it's asked to approve a save, or to unlock one. */
  onAsk: async (_text: string) => {},
  onUnlock: async (_text: string) => {}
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
    await h.onAsk(text);
    return { ciphertext: text };
  },
  decrypt: async (_from: string, text: string) => {
    await h.onUnlock(text);
    return text;
  }
}));
vi.mock('$lib/extensionRestore', () => ({ whenExtensionRestored: async () => {} }));
vi.mock('$lib/signerConnected', () => ({ isSignerConnected: () => true }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) }),
  whenAuthManagerCreated: async () => {
    const { get } = await import('svelte/store');
    const { userPublickey } = await import('$lib/nostr');
    return {
      whenRestored: async () => {},
      getState: () => ({ isAuthenticated: true, publicKey: get(userPublickey) }),
      subscribe: () => () => {}
    };
  }
}));

import { userPublickey } from '$lib/nostr';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { TestRelay, type StoredEvent } from '../../test/testRelay';

// Mocked modules are shared by every tab here, so they're all signed in, or out.
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

const T0 = 1_760_000_000;
const WEEK = '2026-W29';
const alice = generateSecretKey();
const A = getPublicKey(alice);
const DAYS: Record<string, string> = { Milk: 'mon', Tea: 'tue', Oil: 'wed', Rum: 'thu' };

/** One tab, saving one kind of thing. */
interface Tab {
  load(): Promise<unknown>;
  add(name: string): void;
  save(): Promise<unknown>;
  retry(): Promise<unknown>;
  shown(): string[];
  /** Why it isn't saved, or whether it's still being saved. */
  state(): string | undefined;
  /** The whole list or week. */
  remove?(): Promise<unknown>;
  close(): void;
}

const pantryItem = (name: string) => ({
  ...{ id: name, name, normalizedName: name.toLowerCase(), createdAt: 1, updatedAt: 1 }
});
const listItem = (name: string) => ({
  ...{ id: name, name, quantity: '', category: 'other', checked: false, addedAt: 1 },
  origin: 'manual'
});
const names = (items: { name: string }[]) => items.map((i) => i.name).sort();
const mealNames = (days: Record<string, any> = {}) =>
  Object.values(days)
    .map((day) => day.slots.dinner.text)
    .sort();

const KINDS = {
  pantry: {
    dTag: 'pantry',
    body: (items: string[]) => ({ schemaVersion: 1, items: items.map(pantryItem) }),
    read: (body: any) => names(body.items),
    async open() {
      const { pantryStore: store } = await import('./pantryStore');
      return {
        store,
        load: () => store.load(),
        add: (name: string) => void store.addItems(name),
        save: () => store.saveNow(),
        shown: () => names(get(store).pantry.items),
        why: () => get(store).notSaved ?? undefined,
        unsaved: () => get(store).unsaved,
        retry: async () => store.retrySave((await import('$lib/askAgain')).askAgain())
      };
    }
  },
  groceries: {
    dTag: 'grocery-shop',
    body: (items: string[]) => ({
      ...{ id: 'shop', title: 'shop', items: items.map(listItem), recipeLinks: [] }
    }),
    read: (body: any) => names(body.items),
    async open() {
      const { groceryStore: store } = await import('./groceryStore');
      return {
        store,
        load: () => store.load(),
        add: (name: string) => void store.addItem('shop', name, '', 'other'),
        save: () => store.saveNow(),
        shown: () => names(get(store).lists.find((l) => l.id === 'shop')?.items ?? []),
        why: () => get(store.notices).shop?.why,
        unsaved: () => store.hasUnsavedEdit('shop'),
        retry: async () => store.retrySave('shop', (await import('$lib/askAgain')).askAgain()),
        remove: () => store.deleteLists(['shop'])
      };
    }
  },
  'the meal plan': {
    dTag: `mealplan-${WEEK}`,
    body: (items: string[]) => ({
      ...{ schemaVersion: 1, week: WEEK },
      days: Object.fromEntries(
        items.map((text) => [DAYS[text], { slots: { dinner: { type: 'text', text } } }])
      )
    }),
    read: (body: any) => mealNames(body.days),
    async open() {
      const { plannerStore: store } = await import('./plannerStore');
      return {
        store,
        load: () => store.goToWeek(WEEK),
        add: (text: string) =>
          void store.setSlot(WEEK, DAYS[text] as 'mon', 'dinner', { type: 'text', text }),
        save: () => store.saveNow(),
        shown: () => {
          const week = get(store).weeks[WEEK];
          return week?.status === 'ok' ? mealNames(week.plan.days) : [];
        },
        why: () => get(store.notices)[WEEK]?.why,
        unsaved: () => store.hasUnsavedEdit(WEEK),
        retry: () => store.retrySave(WEEK),
        remove: () => store.deleteWeek(WEEK)
      };
    }
  }
};

const storage = fakeKeptStorage();
const relays: TestRelay[] = [];
const clients: NDK[] = [];
const opened: Tab[] = [];
/** Everything the tabs tell each other. */
let said: any[] = [];
let listener: BroadcastChannel;
/** Every tab's, to close them after each test. */
const channels: BroadcastChannel[] = [];
const Channel = BroadcastChannel;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  h.onAsk = h.onUnlock = async () => {};
  vi.stubGlobal('indexedDB', storage.indexedDB);
  vi.stubGlobal('navigator', { locks: storage.locks });
  vi.stubGlobal('localStorage', { getItem: () => A });
  storage.empty();
  said = [];
  vi.stubGlobal(
    'BroadcastChannel',
    class extends Channel {
      constructor(name: string) {
        super(name);
        channels.push(this);
      }
    }
  );
  listener = new BroadcastChannel('zapcooking-saves');
  listener.onmessage = ({ data }: MessageEvent) => void said.push(data);
});
afterEach(async () => {
  opened.splice(0).forEach((tab) => tab.close());
  setPubkey('');
  storage.stopSaving();
  await wait(20);
  channels.splice(0).forEach((channel) => channel.close());
  for (const client of clients.splice(0)) {
    for (const relay of client.pool.relays.values()) relay.disconnect();
  }
  relays.splice(0).forEach((r) => r.close());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function twoTabs(name: keyof typeof KINDS) {
  const kind = KINDS[name];
  /** Dated so that it's the same version for both tabs. */
  const event = (at: number, items: string[]): StoredEvent =>
    finalizeEvent(
      {
        ...{ kind: 30078, created_at: at, tags: [['d', kind.dTag]] },
        content: JSON.stringify({ ...kind.body(items), createdAt: T0, updatedAt: at })
      },
      alice
    );
  const itemsOf = (e: StoredEvent) => kind.read(JSON.parse(e.content));
  /** What a relay has now, as it decides that. */
  const held = (relay: TestRelay) =>
    itemsOf(
      [...relay.events].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))[0]
    );

  function start(): TestRelay {
    const relay = new TestRelay();
    relays.push(relay);
    h.writeRelays = [relay.url];
    relay.events = [event(T0, ['Milk'])];
    return relay;
  }
  async function newTab(): Promise<Tab> {
    vi.resetModules();
    const signer = new NDKPrivateKeySigner(Buffer.from(alice).toString('hex'));
    const client = new NDK({ explicitRelayUrls: h.writeRelays, signer });
    clients.push(client);
    void client.connect();
    await vi.waitFor(() => expect(client.pool.connectedRelays().length).toBe(1));
    const nostr = await import('$lib/nostr');
    (nostr.ndk as any).set(client);
    setPubkey(A);
    const { store, why, unsaved, ...tab } = await kind.open();
    const made: Tab = {
      ...tab,
      state: () => why() ?? (unsaved() ? 'saving' : undefined),
      close() {
        store.destroy();
        store.clear();
      }
    };
    opened.push(made);
    await made.load();
    return made;
  }
  /** Relays have it, and don't return it yet. */
  function hide(relay: TestRelay, hidden: (e: StoredEvent) => boolean) {
    const handle = relay.handle.bind(relay);
    vi.spyOn(relay, 'handle').mockImplementation(
      (...[socket, message]: Parameters<typeof handle>) => {
        if (message[0] !== 'REQ') return handle(socket, message);
        const all = relay.events;
        relay.events = all.filter((e) => !hidden(e));
        handle(socket, message);
        relay.events = all;
      }
    );
  }
  const isHeld = () => storage.isHeld(`zapcooking-saves:${A}:${kind.dTag}`);

  it('saving at the same moment: both changes are kept, and both tabs have them saved', async () => {
    const relay = start();
    const [one, two] = [await newTab(), await newTab()];
    one.add('Tea');
    two.add('Oil');
    await Promise.all([one.save(), two.save()]);
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
    expect([one.state(), two.state()]).toEqual([undefined, undefined]);
  });

  it('offline first, then both send again what was already signed', async () => {
    const relay = start();
    const [one, two] = [await newTab(), await newTab()];
    relay.refuses = true;
    one.add('Tea');
    two.add('Oil');
    await Promise.all([one.save(), two.save()]);
    expect([one.state(), two.state()]).toEqual(['unconfirmed', 'unconfirmed']);
    // Nothing a relay refused is passed on.
    expect(said.filter((m) => 'save' in m)).toEqual([]);
    relay.refuses = false;
    await Promise.all([one.retry(), two.retry()]);
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
    expect([one.state(), two.state()]).toEqual([undefined, undefined]);
  });

  it('a relay returns the first save late: the second tab has it from the first', async () => {
    const relay = start();
    const [one, two] = [await newTab(), await newTab()];
    hide(relay, (e) => itemsOf(e).includes('Tea') && !itemsOf(e).includes('Oil'));
    one.add('Tea');
    two.add('Oil');
    await Promise.all([one.save(), two.save()]);
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
  });

  it('the same for a tab that was opened after the first save', async () => {
    const relay = start();
    const one = await newTab();
    hide(relay, (e) => itemsOf(e).includes('Tea') && !itemsOf(e).includes('Oil'));
    one.add('Tea');
    await one.save();
    const two = await newTab();
    expect(two.shown()).toEqual(['Milk']);
    two.add('Oil');
    await two.save();
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
  });

  it('a signer that never answers in one tab does not hold up the other', async () => {
    const relay = start();
    const [one, two] = [await newTab(), await newTab()];
    let asked = false;
    h.onAsk = async (text: string) => {
      if (!text.includes('Tea')) return;
      asked = true;
      await new Promise(() => {});
    };
    one.add('Tea');
    void one.save();
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(isHeld()).toBe(false);
    two.add('Oil');
    await two.save();
    expect([held(relay), two.state()]).toEqual([['Milk', 'Oil'], undefined]);
  });

  it('nor does one that never answers when it has to unlock the other tab’s save', async () => {
    const relay = start();
    const [one, two, three] = [await newTab(), await newTab(), await newTab()];
    let unlocking = false;
    // The second tab signs before the first one's save is there, so its turn finds that.
    h.onAsk = async (text: string) => {
      if (!text.includes('Oil')) return;
      one.add('Tea');
      await one.save();
      h.onAsk = async () => {};
      h.onUnlock = async () => {
        h.onUnlock = async () => {};
        unlocking = true;
        await new Promise(() => {});
      };
    };
    two.add('Oil');
    void two.save();
    await vi.waitFor(() => expect(unlocking).toBe(true), 3000);
    expect(isHeld()).toBe(false);
    three.add('Rum');
    await three.save();
    expect(held(relay)).toEqual(['Milk', 'Rum', 'Tea']);
  });

  it('a tab that closes during its turn: the next one saves', async () => {
    const relay = start();
    const [one, two] = [await newTab(), await newTab()];
    relay.quiet = true;
    one.add('Tea');
    void one.save();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    two.add('Oil');
    const saved = two.save();
    await wait(200);
    expect(relay.events).toHaveLength(2);
    one.close();
    storage.stopSaving();
    await saved;
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
  });

  it('waits its turn as “Saving…”, and is back on the next visit if it closes then', async () => {
    const relay = start();
    let endTurn = () => {};
    const turn = `zapcooking-saves:${A}:${kind.dTag}`;
    void storage.locks.request(turn, () => new Promise<void>((resolve) => (endTurn = resolve)));
    const tab = await newTab();
    tab.add('Tea');
    void tab.save();
    await wait(300);
    expect([tab.state(), relay.events.length]).toEqual(['saving', 1]);
    tab.close();
    await vi.waitFor(() => expect(storage.rows('copies')).toHaveLength(1));
    endTurn();
    const next = await newTab();
    await vi.waitFor(() => expect(next.state()).toBeUndefined(), 3000);
    expect(next.shown()).toEqual(['Milk', 'Tea']);
    expect(held(relay)).toEqual(['Milk', 'Tea']);
  });

  it('signed out while waiting its turn: nothing is sent', async () => {
    const relay = start();
    let endTurn = () => {};
    const turn = `zapcooking-saves:${A}:${kind.dTag}`;
    void storage.locks.request(turn, () => new Promise<void>((resolve) => (endTurn = resolve)));
    const tab = await newTab();
    tab.add('Tea');
    void tab.save();
    await wait(300);
    tab.close();
    setPubkey('');
    endTurn();
    await wait(700);
    expect(relay.events).toHaveLength(1);
  });

  it('a browser without locks, or without messages between tabs, still saves', async () => {
    const relay = start();
    vi.stubGlobal('navigator', {});
    const one = await newTab();
    one.add('Tea');
    await one.save();
    expect(held(relay)).toEqual(['Milk', 'Tea']);
    vi.stubGlobal('navigator', { locks: storage.locks });
    vi.stubGlobal('BroadcastChannel', undefined);
    const [two, three] = [await newTab(), await newTab()];
    two.add('Oil');
    three.add('Rum');
    await Promise.all([two.save(), three.save()]);
    expect(held(relay)).toEqual(['Milk', 'Oil', 'Rum', 'Tea']);
  });

  if (name !== 'pantry') {
    /** As khatru does: it applies a deletion, and doesn't return it. */
    function dropDeleted(relay: TestRelay) {
      const handle = relay.handle.bind(relay);
      vi.spyOn(relay, 'handle').mockImplementation(
        (...[socket, message]: Parameters<typeof handle>) => {
          handle(socket, message);
          const deletion = relay.events.find((e) => e.kind === 5);
          if (!deletion) return;
          relay.events = relay.events.filter((e) => e.created_at > deletion.created_at);
        }
      );
    }

    it('deleted after a save: does not come back in a tab opened later', async () => {
      const relay = start();
      dropDeleted(relay);
      const one = await newTab();
      one.add('Tea');
      await one.save();
      await one.remove!();
      expect(relay.events).toEqual([]);
      const two = await newTab();
      expect(two.shown()).toEqual([]);
      two.add('Oil');
      await two.save();
      const now = relay.events.map(itemsOf);
      // A list is gone for good. A week can be planned again.
      expect(now).toEqual(name === 'groceries' ? [] : [['Oil']]);
      expect([two.shown(), two.state()]).toEqual([now[0] ?? [], undefined]);
    });

    it('deleted in one tab: another that still shows it does not bring it back', async () => {
      const relay = start();
      dropDeleted(relay);
      const [one, two] = [await newTab(), await newTab()];
      await one.remove!();
      two.add('Oil');
      await two.save();
      // The cook is asked about a list, and a week starts again.
      expect(relay.events.map(itemsOf)).toEqual(name === 'groceries' ? [] : [['Oil']]);
      expect(two.state()).toBe(name === 'groceries' ? 'deleted' : undefined);
    });

    it('Dinner changes does not save over what another tab just saved', async () => {
      const relay = start();
      const one = await newTab();
      hide(relay, (e) => itemsOf(e).includes('Tea'));
      one.add('Tea');
      await one.save();
      const two = await newTab();
      const { dinnerChangeDeps } = await import('$lib/mealplan/dinnerChange/deps');
      const deps = dinnerChangeDeps();
      const mine = { ...kind.body(['Milk', 'Oil']), createdAt: T0, updatedAt: T0 } as any;
      const save = () =>
        name === 'groceries' ? deps.saveList(mine, T0, A) : deps.savePlan(mine, T0, A);
      await expect(save()).rejects.toThrow('may have a newer version');
      expect(held(relay)).toEqual(['Milk', 'Tea']);
      expect(two.shown()).toEqual(['Milk']);
    });

    it('nor does another tab save over what Dinner changes just saved', async () => {
      const relay = start();
      const one = await newTab();
      await newTab();
      const { dinnerChangeDeps } = await import('$lib/mealplan/dinnerChange/deps');
      const deps = dinnerChangeDeps();
      const mine = { ...kind.body(['Milk', 'Oil']), createdAt: T0, updatedAt: T0 } as any;
      one.add('Tea');
      hide(relay, (e) => itemsOf(e).includes('Oil') && !itemsOf(e).includes('Tea'));
      await (name === 'groceries' ? deps.saveList(mine, T0, A) : deps.savePlan(mine, T0, A));
      await one.save();
      expect(held(relay)).toEqual(['Milk', 'Oil', 'Tea']);
    });
  }
}

for (const name of Object.keys(KINDS) as (keyof typeof KINDS)[]) {
  describe(`two tabs and ${name}`, () => twoTabs(name));
}
