import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SIGNER_WAIT_MS } from './signerWait';
import { get } from 'svelte/store';
import { NDKEvent, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';

// A queued post must only ever go out under the account that wrote it.

const h = vi.hoisted(() => {
  // A plain store: svelte/store isn't loaded yet when this runs.
  let value = '';
  const subs = new Set<(v: string) => void>();
  return {
    ndk: null as any,
    swap: null as any,
    connect: async () => {},
    /** False while the stored sign-in is still being restored. */
    isAuthenticated: true,
    /** Records in the fake IndexedDB. */
    records: new Map<string, any>(),
    isOnline: true,
    /** Told which draft to delete. */
    published: vi.fn(),
    onConnect: [] as Array<() => void>,
    onDisconnect: [] as Array<() => void>,
    /** The inbox relays of the people a post mentions. */
    inboxes: [] as string[],
    /** Asks the relays for an id. */
    findSent: vi.fn(),
    user: {
      forgetSubscribers: () => subs.clear(),
      set(v: string) {
        value = v;
        subs.forEach((run) => run(v));
      },
      subscribe(run: (v: string) => void) {
        subs.add(run);
        run(value);
        return () => void subs.delete(run);
      }
    }
  };
});

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({
  ndk: {
    subscribe: (run: (v: any) => void) => {
      run(h.ndk);
      return () => {};
    }
  },
  userPublickey: h.user,
  ensureNdkConnected: () => h.connect(),
  PANTRY_RELAY_URL: 'wss://pantry.example'
}));
vi.mock('$lib/authManager', () => {
  const manager = {
    ensureNip46SignerReady: async () => true,
    getSignerSwap: () => h.swap,
    getState: () => ({ isAuthenticated: h.isAuthenticated }),
    // A prompt the cook ignores: nothing may wait for this.
    whenRestored: () => new Promise<void>(() => {})
  };
  return { getAuthManager: () => manager, whenAuthManagerCreated: async () => manager };
});
vi.mock('$lib/nip65Routing', () => ({
  unionInboxRelayUrls: async (_event: unknown, urls: string[]) => [...urls, ...h.inboxes]
}));
vi.mock('$lib/relayListCache', () => ({ normalizeRelayUrl: (u: string) => u }));
vi.mock('$lib/connectionMonitor', () => ({
  onConnect: (cb: () => void) => h.onConnect.push(cb),
  onDisconnect: (cb: () => void) => h.onDisconnect.push(cb),
  isCurrentlyOnline: () => h.isOnline
}));

vi.mock('$lib/draftStore', () => ({ deletePublishedDraft: h.published }));

vi.mock('$lib/sentLookup', () => ({ findSent: h.findSent }));

/** Just enough IndexedDB for the queue: one store, requests that answer later. */
function fakeIndexedDb() {
  const request = (work: () => unknown, tx?: any) => {
    const req: any = {};
    queueMicrotask(() => {
      try {
        req.result = structuredClone(work());
      } catch (error) {
        req.error = error;
        return req.onerror?.({ target: req });
      }
      req.onsuccess?.({ target: req });
      queueMicrotask(() => tx?.oncomplete?.());
    });
    return req;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx: any = {};
      const write = (item: any) => () => void h.records.set(item.id, structuredClone(item));
      tx.objectStore = () => ({
        getAll: () => request(() => [...h.records.values()], tx),
        get: (id: string) => request(() => h.records.get(id), tx),
        add: (item: any) => request(write(item), tx),
        put: (item: any) => request(write(item), tx),
        delete: (id: string) => request(() => void h.records.delete(id), tx),
        clear: () => request(() => h.records.clear(), tx)
      });
      return tx;
    }
  };
  return { open: () => openWith(db) };
}
function openWith(db: unknown) {
  const req: any = {};
  queueMicrotask(() => {
    req.result = db;
    req.onsuccess?.();
  });
  return req;
}

const alice = NDKPrivateKeySigner.generate();
const bob = NDKPrivateKeySigner.generate();
let ALICE = '';
let BOB = '';
/** What relays were sent. */
let sent: NDKEvent[] = [];
let relaysWork = true;
let queue: typeof import('./publishQueue');

/** Lets real work finish, such as the queue's own `await import()`s. */
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** Moves the clock on, a step at a time so work started on the way keeps up. */
async function tick(ms = 0) {
  await settle();
  const step = Math.max(100, ms / 40);
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
    await settle();
  }
}
const stored = () => [...h.records.values()];
const contents = () => sent.map((e) => e.content);

function signIn(signer: NDKPrivateKeySigner | null, pubkey: string) {
  h.ndk.signer = signer ?? undefined;
  h.user.set(pubkey);
}
/** Signing out or switching empties the queue, as sessionCleanup does. */
async function leaveFor(signer: NDKPrivateKeySigner | null, pubkey: string) {
  signIn(signer, pubkey);
  await queue.publishQueue.clearQueue();
}
function post(content: string, pubkey?: string) {
  const event = new NDKEvent(h.ndk);
  event.kind = 1;
  event.content = content;
  if (pubkey) event.pubkey = pubkey;
  return event;
}
/** Moves the clock on until the publish is over, however long its imports take. */
async function finish<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const done = work.finally(() => (over = true));
  for (let i = 0; i < 200 && !over; i++) await tick(100);
  return done;
}
async function send(event: NDKEvent) {
  return finish(queue.publishQueue.publishWithRetry(event, 'all'));
}
/** Makes the next connect wait, so something else can happen meanwhile. */
function slowConnect() {
  let go!: () => void;
  const wait = new Promise<void>((resolve) => (go = resolve));
  h.connect = () => wait;
  return () => {
    h.connect = async () => {};
    go();
  };
}

beforeEach(async () => {
  ALICE = (await alice.user()).pubkey;
  BOB = (await bob.user()).pubkey;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.records.clear();
  h.published.mockClear();
  h.findSent.mockReset().mockResolvedValue({ found: null, answered: true });
  h.user.forgetSubscribers();
  h.isOnline = true;
  h.onConnect.length = 0;
  h.onDisconnect.length = 0;
  h.swap = null;
  h.connect = async () => {};
  h.isAuthenticated = true;
  const debug: any = () => {};
  debug.extend = () => debug;
  h.ndk = {
    debug,
    assertSigner: () => {},
    pool: {
      relays: new Map([['wss://one.example', {}]]),
      getRelay: (url: string) => ({ url, connect: async () => {}, connectivity: { status: 1 } })
    }
  };
  sent = [];
  relaysWork = true;
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    if (!relaysWork) return new Set();
    sent.push(this);
    return new Set([{ url: 'wss://one.example' }]) as any;
  });
  vi.stubGlobal('window', {});
  vi.stubGlobal('indexedDB', fakeIndexedDb());
  signIn(alice, ALICE);
  await openTab();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Loads the queue as a new page would, with whatever is already stored. */
async function openTab() {
  vi.resetModules();
  queue = await import('./publishQueue');
  // The queue loads these when it first publishes.
  await Promise.all([import('$lib/nostr'), import('$lib/authManager')]);
  await queue.publishQueue.ready();
}
/** Closes the page: nothing it had scheduled or was listening for happens. */
function closeTab() {
  vi.clearAllTimers();
  h.user.forgetSubscribers();
  h.onConnect.length = 0;
  h.onDisconnect.length = 0;
}
function goOffline() {
  h.isOnline = false;
  relaysWork = false;
  h.onDisconnect.forEach((cb: () => void) => cb());
}
function comeBackOnline() {
  h.isOnline = true;
  relaysWork = true;
  h.onConnect.forEach((cb: () => void) => cb());
}

/** Locks shared by every tab, as in a browser. @returns the names of those held */
function shareLocks() {
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
      async request(name: string, _: unknown, run: (lock: unknown) => Promise<void>) {
        if (held.has(name)) return run(null);
        held.add(name);
        try {
          return await run({ name });
        } finally {
          held.delete(name);
        }
      }
    }
  });
  return held;
}

async function queueAlicesPost(content = 'from Alice') {
  relaysWork = false;
  expect(await send(post(content))).toMatchObject({ success: false, queued: true });
  relaysWork = true;
}

describe('a post and its account', () => {
  it('is saved with its author, and the retry goes out signed by them', async () => {
    await queueAlicesPost();
    expect(stored()).toMatchObject([{ pubkey: ALICE, eventData: { content: 'from Alice' } }]);
    expect(get(queue.publishQueueState).pending).toBe(1);

    await tick(3000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
    expect(sent[0].verifySignature(false)).toBe(true);
    expect(stored()).toEqual([]);
    expect(get(queue.publishQueueState).pending).toBe(0);
  });

  it('switching accounts before the retry sends nothing', async () => {
    await queueAlicesPost();
    await leaveFor(bob, BOB);
    await tick(120000);
    expect(sent).toEqual([]);
  });

  it('signing out before the retry sends nothing', async () => {
    await queueAlicesPost();
    await leaveFor(null, '');
    await tick(120000);
    expect(sent).toEqual([]);
  });

  it("is never sent by, shown to, or lost to another account if it's still stored", async () => {
    await queueAlicesPost();
    // Emptying the queue failed: the database was locked.
    signIn(bob, BOB);
    await tick(120000);
    h.onConnect.forEach((cb: () => void) => cb());
    await tick(120000);
    expect(sent).toEqual([]);
    expect(get(queue.publishQueueState).pending).toBe(0);
    expect(stored()).toMatchObject([{ pubkey: ALICE, retryCount: 1 }]);

    // Their own author comes back.
    signIn(alice, ALICE);
    await tick(3000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
  });

  it('a post saved before authors were is left alone', async () => {
    await queueAlicesPost();
    const [old] = stored();
    delete old.pubkey;
    h.records.set(old.id, old);
    h.onConnect.forEach((cb: () => void) => cb());
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toHaveLength(1);
    h.user.set('');
    h.user.set(ALICE);
    await tick(5000);
    await send(post('another'));
    expect(get(queue.publishQueueState).pending).toBe(0);

    // Like any other, it goes after 30 minutes.
    await tick(31 * 60 * 1000);
    await send(post('newer'));
    expect(contents()).toEqual(['another', 'newer']);
    expect(stored()).toEqual([]);
  });
});

describe('the account changes while a post is on its way', () => {
  it('first try: refused, not signed by the next account, and not queued', async () => {
    const go = slowConnect();
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    await tick();
    await leaveFor(bob, BOB);
    go();
    expect(await finish(result)).toMatchObject({ success: false, queued: false });
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('first try, signing out: refused, and nothing is left on the device', async () => {
    const go = slowConnect();
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    await tick();
    await leaveFor(null, '');
    go();
    expect(await finish(result)).toMatchObject({ success: false, queued: false });
    expect(stored()).toEqual([]);
  });

  it('a retry: refused, and not put back in the emptied queue', async () => {
    await queueAlicesPost();
    const go = slowConnect();
    await tick(2500);
    await leaveFor(bob, BOB);
    go();
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('a retry, signing out and back in: not put back in the emptied queue', async () => {
    await queueAlicesPost();
    const go = slowConnect();
    await tick(2500);
    await leaveFor(null, '');
    signIn(alice, ALICE);
    relaysWork = false;
    go();
    await tick(1000);
    expect(stored()).toEqual([]);
  });

  it("a retry: doesn't use up one of the author's tries", async () => {
    await queueAlicesPost();
    const go = slowConnect();
    await tick(2500);
    signIn(bob, BOB);
    go();
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toMatchObject([{ pubkey: ALICE, retryCount: 1 }]);
  });

  it("the next account's own post still goes out", async () => {
    await queueAlicesPost();
    const go = slowConnect();
    await tick(2500);
    await leaveFor(bob, BOB);
    go();
    relaysWork = false;
    await send(post('from Bob'));
    relaysWork = true;
    await tick(120000);
    expect(contents()).toEqual(['from Bob']);
    expect(sent[0].pubkey).toBe(BOB);
  });

  it('the signer is checked too, not only the name on screen', async () => {
    // The next account's signer is in place a moment before its name is.
    h.ndk.signer = bob;
    await send(post('from Alice'));
    expect(sent).toEqual([]);
  });

  it('the name is checked too, not only the signer', async () => {
    const go = slowConnect();
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    await tick();
    h.user.set('');
    go();
    expect(await finish(result)).toMatchObject({ success: false, queued: false });
    expect(sent).toEqual([]);
  });

  it('a switch while signing: the signature is still its author’s', async () => {
    const real = alice.sign.bind(alice);
    vi.spyOn(alice, 'sign').mockImplementation(async (event: any) => {
      h.ndk.signer = bob;
      return real(event);
    });
    const user = alice.user.bind(alice);
    let asked = 0;
    vi.spyOn(alice, 'user').mockImplementation(async () => {
      // Between the check and the signature.
      if (++asked === 2) h.ndk.signer = bob;
      return user();
    });
    await send(post('from Alice'));
    expect(sent[0].pubkey).toBe(ALICE);
    expect(sent[0].verifySignature(false)).toBe(true);
  });
});

describe('around an anonymous post', () => {
  it("uses the account's own signer, not the throwaway one", async () => {
    h.swap = { signer: alice };
    h.ndk.signer = NDKPrivateKeySigner.generate();
    await send(post('from Alice'));
    expect(sent[0].pubkey).toBe(ALICE);
    expect(sent[0].verifySignature(false)).toBe(true);
  });
});

it('nobody signed in: refused, and nothing is queued', async () => {
  signIn(null, '');
  expect(await send(post('from nobody'))).toMatchObject({ success: false, queued: false });
  expect(stored()).toEqual([]);
});

it('an event already signed is published as it is', async () => {
  const event = post('signed earlier');
  await event.sign(alice);
  const { sig } = event;
  expect(await send(event)).toMatchObject({ success: true });
  expect(sent[0].sig).toBe(sig);
});

describe('going offline and coming back', () => {
  it('a post written offline waits without using a try, then goes out once', async () => {
    goOffline();
    expect(await send(post('from Alice'))).toMatchObject({ success: false, queued: true });
    await tick(600000);
    expect(stored()).toMatchObject([{ retryCount: 0 }]);

    comeBackOnline();
    await tick(120000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
    expect(stored()).toEqual([]);
  });

  it('dropping during the first try: it does not count, even if already back', async () => {
    const go = slowConnect();
    relaysWork = false;
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    await tick();
    goOffline();
    h.isOnline = true;
    go();
    expect(await finish(result)).toMatchObject({ queued: true });
    expect(stored()).toMatchObject([{ retryCount: 0 }]);
  });

  it('written offline and refused just as it came back: the try does not count', async () => {
    goOffline();
    const go = slowConnect();
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    await tick();
    h.isOnline = true;
    go();
    await finish(result);
    expect(stored()).toMatchObject([{ retryCount: 0 }]);
  });

  it("a retry cut off by going offline doesn't count, and nothing more is tried", async () => {
    await queueAlicesPost('one');
    await queueAlicesPost('two');
    const before = stored().map((p) => p.retryCount);
    const go = slowConnect();
    await tick(2500);
    goOffline();
    const tried = vi.mocked(NDKEvent.prototype.publish).mock.calls.length;
    go();
    await tick(120000);
    expect(stored().map((p) => p.retryCount)).toEqual(before);
    // Only the one that was under way.
    expect(vi.mocked(NDKEvent.prototype.publish).mock.calls.length - tried).toBe(1);

    comeBackOnline();
    await tick(120000);
    expect(contents().sort()).toEqual(['one', 'two']);
  });

  it('online, three refusals are still the limit', async () => {
    await queueAlicesPost();
    relaysWork = false;
    await tick(120000);
    relaysWork = true;
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toMatchObject([{ retryCount: 3, status: 'stopped' }]);
  });

  it("another account coming back online doesn't send it", async () => {
    goOffline();
    await send(post('from Alice'));
    signIn(bob, BOB);
    comeBackOnline();
    await tick(120000);
    expect(sent).toEqual([]);

    signIn(alice, ALICE);
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
  });
});

describe('opening the page again', () => {
  it('sends what was left, once', async () => {
    await queueAlicesPost();
    closeTab();
    await openTab();
    await tick(120000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
    expect(stored()).toEqual([]);
  });

  it('waits for the sign-in to be restored, without using a try', async () => {
    await queueAlicesPost();
    closeTab();
    h.isAuthenticated = false;
    signIn(null, ALICE);
    await openTab();
    await tick(60000);
    expect(stored()).toMatchObject([{ retryCount: 1 }]);
    expect(sent).toEqual([]);

    h.isAuthenticated = true;
    signIn(alice, ALICE);
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
  });

  it("a restore that never finishes doesn't stop it once the cook signs in again", async () => {
    await queueAlicesPost();
    closeTab();
    h.isAuthenticated = false;
    signIn(null, ALICE);
    await openTab();
    await tick(60000);
    signIn(null, '');
    await tick(60000);
    expect(stored()).toMatchObject([{ retryCount: 1 }]);

    h.isAuthenticated = true;
    signIn(alice, ALICE);
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
  });

  it('a remote signer that takes a minute to come back uses no tries', async () => {
    await queueAlicesPost();
    closeTab();
    h.isAuthenticated = false;
    // Until it has answered, it gives its own key, not the cook's.
    signIn(NDKPrivateKeySigner.generate(), ALICE);
    await openTab();
    await tick(60000);
    expect(stored()).toMatchObject([{ retryCount: 1, status: 'retrying' }]);

    signIn(alice, ALICE);
    h.isAuthenticated = true;
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].pubkey).toBe(ALICE);
    expect(stored()).toEqual([]);
  });

  it('tries again later if the lock or storage fails', async () => {
    let failing = true;
    vi.stubGlobal('navigator', {
      locks: {
        async request(_name: string, _: unknown, run: (lock: unknown) => Promise<void>) {
          if (failing) throw new Error('no locks');
          return run({});
        }
      }
    });
    await queueAlicesPost();
    await tick(5000);
    expect(sent).toEqual([]);
    failing = false;
    await tick(40000);
    expect(contents()).toEqual(['from Alice']);
  });

  it('as someone else sends nothing', async () => {
    await queueAlicesPost();
    closeTab();
    signIn(bob, BOB);
    await openTab();
    await tick(120000);
    expect(sent).toEqual([]);
    expect(stored()).toHaveLength(1);
  });

  it('in two tabs: only one sends it, and the other takes over if that one fails', async () => {
    const held = shareLocks();
    await queueAlicesPost('one');
    closeTab();
    await openTab();
    await openTab();
    const signed = vi.spyOn(NDKEvent.prototype, 'sign');
    const go = slowConnect();
    await tick(5000);
    go();
    await tick(120000);
    expect(signed).toHaveBeenCalledTimes(1);
    expect(contents()).toEqual(['one']);

    // Somewhere else has it: this tab keeps looking until it's free.
    held.add('zapcooking-publish-queue');
    await queueAlicesPost('two');
    await tick(30000);
    expect(contents()).toEqual(['one']);
    held.clear();
    await tick(5000);
    expect(contents()).toEqual(['one', 'two']);
  });
});

describe('a recipe published from a draft', () => {
  const draft = { id: 'draft_1', updatedAt: 5 };
  const publish = () => {
    const recipe = post('Soup');
    recipe.kind = 30023;
    recipe.tags = [['d', 'soup-1']];
    return finish(queue.publishQueue.publishWithRetry(recipe, 'all', draft));
  };

  it('the draft goes once a later try has sent it, not before', async () => {
    signIn(alice, ALICE);
    relaysWork = false;
    expect(await publish()).toMatchObject({ queued: true });
    expect(h.published).not.toHaveBeenCalled();
    relaysWork = true;
    await tick(60000);
    expect(contents()).toEqual(['Soup']);
    expect(h.published.mock.calls).toEqual([[draft]]);
  });

  it('the draft stays if it never goes out', async () => {
    signIn(alice, ALICE);
    relaysWork = false;
    await publish();
    const gaveUp: string[] = [];
    queue.publishQueue.onRecipeGaveUp((address) => gaveUp.push(address));
    await tick(10 * 60000);
    expect(stored()).toMatchObject([{ status: 'failed' }]);
    expect(gaveUp).toEqual([`30023:${ALICE}:soup-1`]);
    expect(h.published).not.toHaveBeenCalled();
  });

  it('sent on the first try: the page deletes it', async () => {
    signIn(alice, ALICE);
    expect(await publish()).toMatchObject({ success: true });
    await tick(60000);
    expect(h.published).not.toHaveBeenCalled();
  });
});

const HOUR = 60 * 60 * 1000;
const items = () => get(queue.unsentItems);
/** What the cook was told. `showToast` keeps only the last, so every change is noted. */
async function watchToasts() {
  const { toasts } = await import('$lib/toast');
  const said: string[] = [];
  toasts.subscribe((list) => list.forEach((t) => said.push(`${t.message}|${t.link?.href ?? ''}`)));
  return said;
}
async function failThreeTimes(content = 'from Alice') {
  relaysWork = false;
  await send(post(content));
  await tick(120000);
  relaysWork = true;
}
const NOT_CONFIRMED =
  "We couldn't confirm that your post was sent. It's saved in Scheduled.|/my-kitchen/scheduled";

describe('a post that never gets through', () => {
  it('back after an hour: it goes out once, with its original date', async () => {
    goOffline();
    await send(post('from Alice'));
    const { created_at } = stored()[0].eventData;
    closeTab();
    vi.setSystemTime(Date.now() + HOUR);
    h.isOnline = true;
    relaysWork = true;
    await openTab();
    await tick(120000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].created_at).toBe(created_at);
    expect(stored()).toEqual([]);
  });

  it('back after 25 hours: not sent, kept, and said once', async () => {
    goOffline();
    await send(post('from Alice'));
    closeTab();
    vi.setSystemTime(Date.now() + 25 * HOUR);
    h.isOnline = true;
    relaysWork = true;
    await openTab();
    const said = await watchToasts();
    await tick(120000);
    expect(sent).toEqual([]);
    expect(items()).toMatchObject([{ status: 'stopped', eventData: { content: 'from Alice' } }]);
    expect(said).toEqual([NOT_CONFIRMED]);

    // Nothing more happens, however often the page is opened.
    closeTab();
    await openTab();
    const saidAgain = await watchToasts();
    await tick(120000);
    comeBackOnline();
    await tick(120000);
    await send(post('another'));
    expect(contents()).toEqual(['another']);
    expect(items()).toHaveLength(1);
    expect(saidAgain).toEqual([]);
    expect(h.findSent).toHaveBeenCalledTimes(1);
  });

  it('a day runs out while the page stays open', async () => {
    goOffline();
    await send(post('from Alice'));
    await tick(25 * HOUR);
    comeBackOnline();
    await tick(5000);
    expect(sent).toEqual([]);
    expect(items()).toMatchObject([{ status: 'stopped' }]);
  });

  it('three failed tries: the same, without a reload', async () => {
    const said = await watchToasts();
    await failThreeTimes();
    expect(items()).toMatchObject([{ status: 'stopped', retryCount: 3 }]);
    expect(said).toEqual([NOT_CONFIRMED]);
    expect(get(queue.publishQueueState).pending).toBe(0);
    await tick(HOUR);
    expect(sent).toEqual([]);
  });

  it('several together: one message, with the number', async () => {
    goOffline();
    await send(post('one'));
    await send(post('two'));
    const said = await watchToasts();
    await tick(25 * HOUR);
    comeBackOnline();
    await tick(5000);
    expect(said).toEqual([
      "We couldn't confirm that 2 items were sent. They're saved in Scheduled.|/my-kitchen/scheduled"
    ]);
    expect(items().map((i) => i.eventData.content)).toEqual(['two', 'one']);
  });

  it('given up on before this version: shown too', async () => {
    await failThreeTimes();
    const [old] = stored();
    h.records.set(old.id, { ...old, status: 'failed', checked: undefined });
    closeTab();
    await openTab();
    await tick(5000);
    expect(items()).toMatchObject([{ status: 'stopped' }]);
  });
});

describe('a relay that took it without saying so', () => {
  const found = async () => {
    const event = post('from Alice');
    event.created_at = 1;
    await event.sign(alice);
    h.findSent.mockResolvedValue({ found: event, answered: true });
    return event;
  };

  it('is asked for the id the post would have had, though it was never signed', async () => {
    goOffline();
    const event = post('soup for @npub1 #soup nostr:note1 #Dinner', ALICE);
    h.connect = async () => {
      throw new Error('no connection');
    };
    await send(event);
    expect(event.sig).toBeFalsy();
    const { eventData } = stored()[0];
    await tick(25 * HOUR);
    h.connect = async () => {};
    comeBackOnline();
    await tick(5000);

    const signed = new NDKEvent(h.ndk, structuredClone(eventData) as any);
    await signed.sign(alice);
    expect(h.findSent.mock.calls[0].slice(1)).toEqual([signed.id, ['wss://one.example']]);
  });

  it('is not listed, and the cook is told', async () => {
    const event = await found();
    const said = await watchToasts();
    const heard: string[] = [];
    queue.publishQueue.onSent((e) => heard.push(e.id!));
    await failThreeTimes();
    expect(stored()).toEqual([]);
    expect(items()).toEqual([]);
    expect(heard).toEqual([event.id]);
    const { eventIdPath } = await import('$lib/utils/eventUrl');
    expect(said).toEqual([`This post was already sent|${eventIdPath(event.id)}`]);
  });

  it('stopped while offline: looked for once the connection is back', async () => {
    goOffline();
    await send(post('from Alice'));
    closeTab();
    vi.setSystemTime(Date.now() + 25 * HOUR);
    await openTab();
    await tick(5000);
    expect(items()).toMatchObject([{ status: 'stopped', checked: false }]);
    expect(h.findSent).not.toHaveBeenCalled();
    await found();
    comeBackOnline();
    await tick(5000);
    expect(stored()).toEqual([]);
  });

  it("no answer: it's asked again only when the connection comes back or the page opens", async () => {
    h.findSent.mockResolvedValue({ found: null, answered: false });
    const said = await watchToasts();
    await failThreeTimes();
    expect(h.findSent).toHaveBeenCalledTimes(1);
    await queueAlicesPost('another');
    await tick(120000);
    expect(h.findSent).toHaveBeenCalledTimes(1);
    comeBackOnline();
    await tick(5000);
    expect(h.findSent).toHaveBeenCalledTimes(2);
    h.findSent.mockResolvedValue({ found: null, answered: true });
    comeBackOnline();
    await tick(5000);
    expect(items()).toMatchObject([{ checked: true }]);
    expect(said).toEqual([NOT_CONFIRMED]);
  });

  it('can be looked for before the signer is back', async () => {
    await failThreeTimes();
    h.ndk.signer = undefined;
    await finish(queue.publishQueue.wasSent(items()[0]));
    const [before, after] = h.findSent.mock.calls.map((call: unknown[]) => call[1]);
    expect(after).toBe(before);
  });

  it('asked again before posting it again', async () => {
    await failThreeTimes();
    const [item] = items();
    expect(await finish(queue.publishQueue.wasSent(item))).toBe(false);
    expect(items()).toHaveLength(1);
    await found();
    expect(await finish(queue.publishQueue.wasSent(item))).toBe(true);
    expect(stored()).toEqual([]);
  });

  it('relays that fail to answer at all let the cook carry on', async () => {
    h.findSent.mockRejectedValue(new Error('broken'));
    await failThreeTimes();
    expect(await finish(queue.publishQueue.wasSent(items()[0]))).toBe(false);
    expect(items()).toHaveLength(1);
  });
});

describe('before the first try is over', () => {
  /** Posts, and stops at the point where the relays are being connected to. */
  async function startPosting(replaces: string[] = []) {
    const go = slowConnect();
    const onSaved = vi.fn();
    const event = post('from Alice');
    const result = queue.publishQueue.publishWithRetry(event, 'all', undefined, replaces, onSaved);
    await tick();
    return { go, onSaved, event, result };
  }

  it('is already saved, and the page is told it can let go of the text', async () => {
    const { go, onSaved, result } = await startPosting();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject([{ pubkey: ALICE, eventData: { content: 'from Alice' } }]);
    go();
    expect(await finish(result)).toEqual({ success: true, queued: false });
    expect(stored()).toEqual([]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('the page closes: it goes out next time, with the date and id it had', async () => {
    const { event } = await startPosting();
    const { created_at } = event;
    closeTab();
    h.connect = async () => {};
    await tick(HOUR);
    await openTab();
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
    expect(sent[0].created_at).toBe(created_at);
    await event.sign(alice);
    expect(sent[0].id).toBe(event.id);
    expect(stored()).toEqual([]);
  });

  it('counts if the cook signs out, but is not shown as late', async () => {
    const { go, result } = await startPosting();
    expect(await queue.publishQueue.countUnsent()).toBe(1);
    expect(items()).toEqual([]);
    expect(get(queue.publishQueueState).pending).toBe(0);
    relaysWork = false;
    go();
    expect(await finish(result)).toMatchObject({ queued: true });
    expect(items()).toHaveLength(1);
    expect(get(queue.publishQueueState).pending).toBe(1);
  });

  it("the queue coming round doesn't send it as well, and it can't be removed", async () => {
    const { go, result } = await startPosting();
    const [{ id }] = stored();
    comeBackOnline();
    await tick(5000);
    expect(await queue.publishQueue.discard(id)).toBe(false);
    go();
    await finish(result);
    await tick(60000);
    expect(contents()).toEqual(['from Alice']);
  });

  it('signing out, then in again, before it fails: it stays deleted', async () => {
    const { go, result } = await startPosting();
    await leaveFor(null, '');
    signIn(alice, ALICE);
    relaysWork = false;
    go();
    expect(await finish(result)).toMatchObject({ success: false, queued: false });
    expect(stored()).toEqual([]);
  });

  it('an older one it takes the place of is gone once it is saved', async () => {
    await failThreeTimes('old');
    const [{ id }] = items();
    const { go, result } = await startPosting([id]);
    expect(stored().map((p) => p.eventData.content)).toEqual(['from Alice']);
    go();
    await finish(result);
  });

  it("another tab doesn't show it as late, and sends it if that tab closes", async () => {
    const held = shareLocks();
    await startPosting();
    const [item] = stored();
    closeTab();
    h.connect = async () => {};
    await openTab();
    await tick(500);
    expect(items()).toEqual([]);
    await tick(10000);
    expect(sent).toEqual([]);
    // That tab is closed, which lets go of its locks.
    held.delete(`zapcooking-publish-queue:${item.id}`);
    await tick(40000);
    expect(contents()).toEqual(['from Alice']);
    expect(stored()).toEqual([]);
  });

  it('a tab with nothing to do hears of it, and sends it if the other one closes', async () => {
    const lock = 'zapcooking-publish-queue:other';
    const held = shareLocks();
    held.add(lock);
    await tick(60000);
    h.records.set('other', {
      id: 'other',
      pubkey: ALICE,
      eventData: { kind: 1, content: 'other tab', tags: [], created_at: 1000 },
      relayMode: 'all',
      createdAt: Date.now(),
      retryCount: 0,
      lastAttempt: null,
      lastError: null,
      status: 'pending'
    });
    const otherTab = new BroadcastChannel('zapcooking-publish-queue');
    otherTab.postMessage({});
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    otherTab.close();
    await tick(1000);
    expect(items()).toEqual([]);
    held.delete(lock);
    await tick(35000);
    expect(contents()).toEqual(['other tab']);
  });

  it('signed out before it could be saved: nothing is left on the device', async () => {
    const result = queue.publishQueue.publishWithRetry(post('from Alice'), 'all');
    // Emptying the queue is over before the post gets there.
    signIn(null, '');
    const go = slowConnect();
    await tick();
    expect(stored()).toEqual([]);
    go();
    expect(await finish(result)).toMatchObject({ success: false, queued: false });
  });
});

describe("a browser that can't save it", () => {
  for (const how of ['has no storage', 'is full'])
    it(`${how}: the page is not told it is saved, nor that it will be tried again`, async () => {
      if (how === 'has no storage') {
        vi.stubGlobal('indexedDB', undefined);
        closeTab();
        await openTab();
      } else {
        vi.spyOn(h.records, 'set').mockImplementation(() => {
          throw new Error('full');
        });
      }
      const onSaved = vi.fn();
      const send = () =>
        finish(queue.publishQueue.publishWithRetry(post('x'), 'all', undefined, [], onSaved));
      relaysWork = false;
      expect(await send()).toMatchObject({ success: false, queued: false });
      relaysWork = true;
      expect(await send()).toEqual({ success: true, queued: false });
      expect(onSaved).not.toHaveBeenCalled();
    });

  it('a signing app that never answers is given up on, and nothing goes out if it answers later', async () => {
    vi.spyOn(h.records, 'set').mockImplementation(() => {
      throw new Error('full');
    });
    let answer = (_sig: string) => {};
    vi.spyOn(alice, 'sign').mockImplementation(() => new Promise((done) => (answer = done)));
    let result: unknown;
    void queue.publishQueue.publishWithRetry(post('x'), 'all').then((r) => (result = r));
    await tick(SIGNER_WAIT_MS + 10_000);
    expect(result).toMatchObject({ success: false, queued: false });
    expect((result as { error: string }).error).toContain("didn't answer");
    answer('f'.repeat(128));
    await tick(5000);
    expect(sent).toEqual([]);
  });

  it('sent anyway: an older one it takes the place of goes', async () => {
    await failThreeTimes();
    const [{ id }] = items();
    vi.spyOn(h.records, 'set').mockImplementation(() => {
      throw new Error('full');
    });
    const work = queue.publishQueue.publishWithRetry(post('edited'), 'all', undefined, [id]);
    expect(await finish(work)).toMatchObject({ success: true });
    expect(stored()).toEqual([]);
  });
});

describe('posting a stopped one again', () => {
  const again = async (content: string) => {
    const [{ id }] = items();
    return finish(queue.publishQueue.publishWithRetry(post(content), 'all', undefined, [id]));
  };

  it('sent: the old one goes', async () => {
    await failThreeTimes();
    expect(await again('edited')).toMatchObject({ success: true });
    await tick();
    expect(stored()).toEqual([]);
  });

  it('waiting: the new one takes its place', async () => {
    await failThreeTimes();
    relaysWork = false;
    expect(await again('edited')).toMatchObject({ queued: true });
    await tick();
    expect(items().map((i) => i.eventData.content)).toEqual(['edited']);
  });

  it('refused: one of them stays', async () => {
    await failThreeTimes();
    const go = slowConnect();
    const result = again('edited');
    await tick();
    h.user.set('');
    go();
    expect(await result).toMatchObject({ success: false, queued: false });
    expect(stored()).toHaveLength(1);
  });
});

describe('removing one', () => {
  it('waiting: it never goes out', async () => {
    await queueAlicesPost();
    expect(await queue.publishQueue.discard(items()[0].id)).toBe(true);
    await tick(120000);
    expect(sent).toEqual([]);
    expect(items()).toEqual([]);
  });

  it("not while it's being sent", async () => {
    await queueAlicesPost();
    const go = slowConnect();
    await tick(2500);
    const [{ id }] = items();
    expect([...get(queue.sendingItems)]).toEqual([id]);
    expect(await queue.publishQueue.discard(id)).toBe(false);
    go();
    await tick(5000);
    expect(contents()).toEqual(['from Alice']);
    expect(get(queue.sendingItems).size).toBe(0);
  });

  it('not while another tab is sending it', async () => {
    await failThreeTimes();
    const asked: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: async (name: string, _: unknown, run: (lock: unknown) => unknown) => {
          asked.push(name);
          return run(null);
        }
      }
    });
    const [{ id }] = items();
    expect(await queue.publishQueue.discard(id)).toBe(false);
    expect(asked).toEqual([`zapcooking-publish-queue:${id}`]);
    expect(stored()).toHaveLength(1);
  });

  it('removed while an earlier one is being sent: it still never goes out', async () => {
    await queueAlicesPost('one');
    await queueAlicesPost('two');
    const go = slowConnect();
    await tick(2500);
    const other = items().find((i) => !get(queue.sendingItems).has(i.id))!;
    expect(await queue.publishQueue.discard(other.id)).toBe(true);
    go();
    await tick(120000);
    expect(sent).toHaveLength(1);
    expect(contents()).not.toContain(other.eventData.content);
  });
});

it('given up on in another tab while an earlier one is being sent: not sent', async () => {
  await queueAlicesPost('one');
  await queueAlicesPost('two');
  const go = slowConnect();
  await tick(2500);
  const other = stored().find((p) => !get(queue.sendingItems).has(p.id));
  h.records.set(other.id, { ...other, status: 'stopped', checked: true });
  go();
  await tick(120000);
  expect(sent).toHaveLength(1);
  expect(contents()).not.toContain(other.eventData.content);
});

describe('what signing out or changing account loses', () => {
  const recipe = async () => {
    const event = post('Soup');
    event.kind = 30023;
    const worked = relaysWork;
    relaysWork = false;
    await send(event);
    relaysWork = worked;
  };

  it('a waiting recipe counts, but has no row', async () => {
    goOffline();
    await recipe();
    await send(post('from Alice'));
    expect(items().map((i) => i.eventData.content)).toEqual(['from Alice']);
    expect(await queue.publishQueue.countUnsent()).toBe(2);
    // Recipes are still dropped after 30 minutes: the draft is there.
    const gaveUp: string[] = [];
    queue.publishQueue.onRecipeGaveUp((address) => gaveUp.push(address));
    await tick(HOUR);
    expect(await queue.publishQueue.countUnsent()).toBe(1);
    expect(gaveUp).toHaveLength(1);
  });

  it('a recipe that gave up does not count', async () => {
    await recipe();
    relaysWork = false;
    await tick(120000);
    expect(stored()).toMatchObject([{ status: 'failed' }]);
    expect(await queue.publishQueue.countUnsent()).toBe(0);
  });

  it("another account's are not shown or counted, and only theirs are deleted", async () => {
    await failThreeTimes();
    signIn(bob, BOB);
    expect(items()).toEqual([]);
    await tick();
    expect(items()).toEqual([]);
    expect(await queue.publishQueue.countUnsent()).toBe(0);
    goOffline();
    await send(post('from Bob'));
    // One saved without an author goes too, but nobody can be told whose it was.
    const [{ pubkey: _, ...unowned }] = stored();
    h.records.set('unowned', { ...unowned, id: 'unowned' });
    expect(await queue.publishQueue.clearOthers(BOB)).toBe(1);
    expect(stored()).toMatchObject([{ pubkey: BOB }]);
  });
});

describe('a post for the Pantry only', () => {
  afterEach(() => {
    h.inboxes = [];
  });
  const relaysOf = async (mode: string) => {
    const { publishQueue } = await import('./publishQueue');
    const event = { kind: 1, tags: [['p', 'b'.repeat(64)]] };
    const ndk = { pool: { relays: new Map([['wss://everyone.example', {}]]) } };
    return (publishQueue as any).relayUrlsFor(event, mode, ndk);
  };
  it('does not go to the inboxes of the people it mentions', async () => {
    h.inboxes = ['wss://their-inbox.example'];
    expect(await relaysOf('pantry')).toEqual(['wss://pantry.example']);
    expect(await relaysOf('all')).toEqual(['wss://everyone.example', 'wss://their-inbox.example']);
  });
});
