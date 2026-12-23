/**
 * Another device's version that a save from here replaced on relays, and that's found
 * too late for the save to have it (#1212), for the pantry, grocery lists and the meal
 * plan: real NDK, stores and services against a small relay in memory. For one that's
 * found while the save is being sent, see each store's own tests too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const h = vi.hoisted(() => ({ writeRelays: [] as string[], asks: 0 }));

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
    h.asks++;
    return { ciphertext: text };
  },
  decrypt: async (_from: string, text: string) => text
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

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { dinnerChangeDeps } from '$lib/mealplan/dinnerChange/deps';
import { deleteKept } from '$lib/keptChanges';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { KINDS } from '../../test/kitchenStores';
import { TestRelay, type StoredEvent } from '../../test/testRelay';

import { plannerStore } from './plannerStore';

// So a save doesn't wait half a second for other tabs. Those messages: twoTabs.test.ts.
Reflect.deleteProperty(globalThis, 'BroadcastChannel');
const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

const T0 = 1_760_000_000;
const alice = generateSecretKey();
const A = getPublicKey(alice);
const storage = fakeKeptStorage();
let relay: TestRelay;
let client: NDK;

function late(name: keyof typeof KINDS) {
  const kind = KINDS[name];
  let tab: Awaited<ReturnType<(typeof kind)['open']>>;
  const event = (at: number, items: string[]): StoredEvent =>
    finalizeEvent(
      {
        ...{ kind: 30078, created_at: at, tags: [['d', kind.dTag]] },
        content: JSON.stringify({ ...kind.body(items), createdAt: T0, updatedAt: at })
      },
      alice
    );
  /** What the relay has now, as it decides that. */
  const newest = () =>
    [...relay.events].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))[0];
  const held = () => kind.read(JSON.parse(newest().content));
  const state = () => tab.why() ?? (tab.unsaved() ? 'saving' : undefined);
  /** Everywhere, and nothing left to do. */
  const expectSaved = (items: string[]) =>
    expect([held(), tab.shown(), state()]).toEqual([items, items, undefined]);

  beforeEach(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    vi.stubGlobal('indexedDB', storage.indexedDB);
    vi.stubGlobal('navigator', { locks: storage.locks });
    vi.stubGlobal('localStorage', { getItem: () => A });
    storage.empty();
    h.asks = 0;
    relay = new TestRelay();
    h.writeRelays = [relay.url];
    relay.events = [event(T0, ['Milk'])];
    const signer = new NDKPrivateKeySigner(Buffer.from(alice).toString('hex'));
    client = new NDK({ explicitRelayUrls: h.writeRelays, signer });
    void client.connect();
    await vi.waitFor(() => expect(client.pool.connectedRelays().length).toBe(1));
    setNdk(client);
    setPubkey(A);
    tab = await kind.open();
    await tab.load();
  });
  afterEach(() => {
    tab.store.clear();
    setPubkey('');
    storage.stopSaving();
    for (const r of client.pool.relays.values()) r.disconnect();
    relay.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A load that starts now. Call the result for its answer: what the relay had at some point. */
  async function slowLoad() {
    const handle = relay.handle.bind(relay);
    let answer: (() => void) | undefined;
    vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
      // Not NDK's own requests for the account's settings.
      const isLoad = message[0] === 'REQ' && message[2].kinds?.includes(30078);
      if (isLoad && !answer) answer = () => handle(socket, message);
      else handle(socket, message);
    });
    const loading = tab.load();
    await vi.waitFor(() => expect(answer).toBeDefined());
    return async (had: StoredEvent) => {
      const now = relay.events;
      relay.events = [had];
      answer!();
      relay.events = now;
      await loading;
    };
  }
  /** A load that only gets this version, from a relay that's behind. */
  const loadFinds = async (had: StoredEvent) => (await slowLoad())(had);
  /** Sends an edit, and waits until the relay has it. It hasn't said so. */
  async function sending(item: string) {
    const count = relay.events.length;
    relay.quiet = true;
    tab.add(item);
    const saving = tab.save();
    await vi.waitFor(() => expect(relay.events).toHaveLength(count + 1));
    relay.quiet = false;
    const sent = relay.events[count];
    return {
      sent,
      async confirmed() {
        for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
        await saving;
      },
      /** The relay's answer never comes. NDK waits 2.5 seconds for it. */
      async unconfirmed() {
        await saving;
        expect(state()).toBe('unconfirmed');
      }
    };
  }
  const theirs = () => event(T0 + 10, ['Milk', 'Eggs']);
  function withItem(content: string, item: string): string {
    const both = JSON.parse(content);
    const more: any = kind.body([item]);
    both.items?.push(...more.items);
    Object.assign(both.days ?? {}, more.days);
    return JSON.stringify(both);
  }

  describe('found once the edit is saved', () => {
    it('both are saved', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      await answer(theirs());
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Tea']);
      expect(h.asks).toBe(2);
    });

    it('saves both by itself, without another edit', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      await answer(theirs());
      expect(state()).toBe('saving');
      await vi.waitFor(() => expectSaved(['Eggs', 'Milk', 'Tea']), 4000);
    });

    it('after two edits, and while there is a third', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      tab.add('Oil');
      await tab.save();
      tab.add('Rum');
      await answer(theirs());
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Oil', 'Rum', 'Tea']);
    });

    it('while a second edit is being sent', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      const { confirmed } = await sending('Oil');
      await answer(theirs());
      await confirmed();
      expectSaved(['Eggs', 'Milk', 'Oil', 'Tea']);
    });

    it('two of them, the older one last: nothing the newer one took off is back', async () => {
      tab.add('Tea');
      await tab.save();
      await loadFinds(event(T0 + 20, ['Milk', 'Eggs']));
      await tab.save();
      await loadFinds(event(T0 + 10, ['Milk', 'Eggs', 'Jam']));
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });

    it('after an earlier save from here is found', async () => {
      tab.add('Tea');
      await tab.save();
      const first = newest();
      tab.add('Oil');
      await tab.save();
      await loadFinds(first);
      await loadFinds(theirs());
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Oil', 'Tea']);
    });

    it('the page closes before it is saved: it is kept', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      relay.refuses = true;
      await answer(theirs());
      await tab.save();
      await vi.waitFor(() => expect(storage.rows('copies')).toHaveLength(1));
      tab.store.clear();
      storage.stopSaving();
      relay.refuses = false;
      await tab.load();
      await vi.waitFor(() => expectSaved(['Eggs', 'Milk', 'Tea']), 3000);
    });

    it('has nothing that is not here: the signer is not asked again', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      await answer(event(T0 + 10, ['Milk']));
      await tab.save();
      expectSaved(['Milk', 'Tea']);
      expect(h.asks).toBe(1);
    });
  });

  describe('not one that is already in here', () => {
    it('an earlier save from here', async () => {
      tab.add('Tea');
      await tab.save();
      const first = newest();
      tab.takeOff('Tea');
      await tab.save();
      await loadFinds(first);
      await tab.save();
      expectSaved(['Milk']);
      expect(h.asks).toBe(2);
    });

    it('older than the one that was opened, or than one found since', async () => {
      relay.events.push(event(T0 + 20, ['Milk', 'Oil']));
      tab.add('Tea');
      await tab.save();
      await loadFinds(event(T0 - 10, ['Milk', 'Jam']));
      await loadFinds(theirs());
      await tab.save();
      expectSaved(['Milk', 'Oil', 'Tea']);
    });
  });

  describe('one from before what is here, once it is forgotten which saves came from here', () => {
    const old = () => event(T0 - 10, ['Milk', 'Jam']);

    it('the page closed, and the edit was put back', async () => {
      relay.refuses = true;
      tab.add('Tea');
      await tab.save();
      await vi.waitFor(() => expect(storage.rows('copies')).toHaveLength(1));
      tab.store.clear();
      storage.stopSaving();
      relay.refuses = false;
      await tab.load();
      await vi.waitFor(() => expectSaved(['Milk', 'Tea']), 3000);
      await loadFinds(old());
      await tab.save();
      expectSaved(['Milk', 'Tea']);
    });

    it('signed out in another tab, where unsaved changes were deleted', async () => {
      relay.refuses = true;
      tab.add('Tea');
      await tab.save();
      await vi.waitFor(() => expect(storage.rows('copies')).toHaveLength(1));
      await deleteKept(A);
      // Before this tab knows. It then loads what it started with.
      tab.takeOff('Milk');
      tab.add('Oil');
      relay.refuses = false;
      await tab.save();
      await loadFinds(old());
      await tab.save();
      await vi.waitFor(() => expectSaved(['Oil']), 3000);
    });
  });

  if (name === 'groceries') {
    it('a second load during the send finds the edit itself: the first is still used', async () => {
      const { sent, confirmed } = await sending('Tea');
      await loadFinds(theirs());
      await loadFinds(sent);
      await confirmed();
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });
  }

  if (name === 'the meal plan') {
    it('one from before the week was deleted does not come back', async () => {
      const answer = await slowLoad();
      tab.add('Tea');
      await tab.save();
      await plannerStore.deleteWeek('2026-W29');
      await answer(theirs());
      await tab.save();
      expect([tab.shown(), state()]).toEqual([[], undefined]);
    });
  }

  describe('the relay took the edit and never said so', () => {
    it('found before that is clear', async () => {
      const answer = await slowLoad();
      const { unconfirmed } = await sending('Tea');
      await answer(theirs());
      await unconfirmed();
      await tab.retry();
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });

    it('and another device saved on top of it: nothing is left to save', async () => {
      const answer = await slowLoad();
      const { sent } = await sending('Tea');
      const onTop = finalizeEvent(
        { ...sent, created_at: sent.created_at + 1, content: withItem(sent.content, 'Eggs') },
        alice
      );
      relay.events.push(onTop);
      await answer(onTop);
      await vi.waitFor(() => expectSaved(['Eggs', 'Milk', 'Tea']), 4000);
      expect(h.asks).toBe(1);
    });

    it('found after that', async () => {
      const answer = await slowLoad();
      const { unconfirmed } = await sending('Tea');
      await unconfirmed();
      await answer(theirs());
      await tab.retry();
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });

    it('found while the next try is asking', async () => {
      const answer = await slowLoad();
      const { unconfirmed } = await sending('Tea');
      await unconfirmed();
      relay.slow = 100;
      const saving = tab.retry();
      await new Promise((r) => setTimeout(r, 50));
      relay.slow = 0;
      await answer(theirs());
      await saving;
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });

    it('found once the next try finds the edit there', async () => {
      const answer = await slowLoad();
      const { unconfirmed } = await sending('Tea');
      await unconfirmed();
      await tab.retry();
      expectSaved(['Milk', 'Tea']);
      await answer(theirs());
      await tab.save();
      expectSaved(['Eggs', 'Milk', 'Tea']);
    });

    it('found before that is clear, and the page closes: it is kept', async () => {
      const answer = await slowLoad();
      const { unconfirmed } = await sending('Tea');
      await answer(theirs());
      await unconfirmed();
      await vi.waitFor(() => expect(storage.rows('copies')).toHaveLength(1));
      tab.store.clear();
      storage.stopSaving();
      await tab.load();
      await vi.waitFor(() => expectSaved(['Eggs', 'Milk', 'Tea']), 3000);
    });
  });

  if (name !== 'pantry') {
    /** Dinner changes adds Oil to what the relay has, saves it, and puts that on screen here. */
    async function dinner() {
      const deps = dinnerChangeDeps();
      const { created_at: after, content } = newest();
      const both = JSON.parse(withItem(content, 'Oil'));
      const over = { at: after, list: JSON.parse(content), plan: JSON.parse(content) };
      if (name === 'groceries') deps.adoptList(both, await deps.saveList(both, after, A), over);
      else deps.adoptPlan(both.week, both, await deps.savePlan(both, after, A), over);
    }
    /** So that Dinner changes can save during a save that has its turn: a browser without locks. */
    const noTurns = () => vi.stubGlobal('navigator', {});

    describe('Dinner changes saves on top of the edit', () => {
      it('before the edit is confirmed, and after it is found', async () => {
        noTurns();
        const answer = await slowLoad();
        const { confirmed } = await sending('Tea');
        await answer(theirs());
        await dinner();
        await confirmed();
        expectSaved(['Eggs', 'Milk', 'Oil', 'Tea']);
      });

      it('and the one that is found is dated between the two', async () => {
        noTurns();
        const answer = await slowLoad();
        const { sent, confirmed } = await sending('Tea');
        await answer(event(sent.created_at + 1, ['Milk', 'Eggs']));
        await new Promise((r) => setTimeout(r, 2000));
        await dinner();
        expect(newest().created_at).toBeGreaterThan(sent.created_at + 1);
        await confirmed();
        expectSaved(['Eggs', 'Milk', 'Oil', 'Tea']);
      });

      it('before it is found', async () => {
        const answer = await slowLoad();
        tab.add('Tea');
        await tab.save();
        await dinner();
        await answer(theirs());
        await tab.save();
        expectSaved(['Eggs', 'Milk', 'Oil', 'Tea']);
      });

      it('before there is any edit here', async () => {
        const answer = await slowLoad();
        await dinner();
        await answer(theirs());
        await tab.save();
        expectSaved(['Eggs', 'Milk', 'Oil']);
      });

      it('on a version this tab has not seen, and an even older one is found', async () => {
        const answer = await slowLoad();
        relay.events.push(event(T0 + 20, ['Milk', 'Jam']));
        await dinner();
        await answer(theirs());
        await tab.save();
        expectSaved(['Jam', 'Milk', 'Oil']);
      });

      it('while an edit made during that waits its turn: both are saved', async () => {
        relay.quiet = true;
        const saving = dinner();
        await vi.waitFor(() => expect(relay.events).toHaveLength(2));
        relay.quiet = false;
        tab.add('Tea');
        const edit = tab.save();
        for (const socket of relay.sockets) socket.reply(['OK', newest().id, true, '']);
        await Promise.all([saving, edit]);
        expectSaved(['Milk', 'Oil', 'Tea']);
      });

      it('from before an edit that is still being sent: it says no, and the edit is safe', async () => {
        const deps = dinnerChangeDeps();
        const old: any = { ...kind.body(['Milk', 'Oil']), createdAt: T0, updatedAt: T0 };
        const { confirmed } = await sending('Tea');
        const saving = expect(
          name === 'groceries' ? deps.saveList(old, T0, A) : deps.savePlan(old, T0, A)
        ).rejects.toThrow('may have a newer version');
        await confirmed();
        await saving;
        expectSaved(['Milk', 'Tea']);
      });

      it('and what it saved is taken off here: a late load does not bring that back', async () => {
        tab.add('Tea');
        await tab.save();
        await dinner();
        const saved = newest();
        tab.takeOff('Oil');
        await tab.save();
        await loadFinds(saved);
        await tab.save();
        expectSaved(['Milk', 'Tea']);
      });

      it('on top of the other device’s version: that one is already in it', async () => {
        const answer = await slowLoad();
        relay.events.push(theirs());
        await dinner();
        tab.takeOff('Eggs');
        await tab.save();
        await answer(theirs());
        await tab.save();
        expectSaved(['Milk', 'Oil']);
      });
    });
  }
}

for (const name of Object.keys(KINDS) as (keyof typeof KINDS)[]) {
  describe(name, () => late(name));
}
