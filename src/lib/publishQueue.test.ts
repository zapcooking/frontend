import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  unionInboxRelayUrls: async (_event: unknown, urls: string[]) => urls
}));
vi.mock('$lib/relayListCache', () => ({ normalizeRelayUrl: (u: string) => u }));
vi.mock('$lib/connectionMonitor', () => ({
  onConnect: (cb: () => void) => h.onConnect.push(cb),
  onDisconnect: (cb: () => void) => h.onDisconnect.push(cb),
  isCurrentlyOnline: () => h.isOnline
}));

vi.mock('$lib/draftStore', () => ({ deletePublishedDraft: h.published }));

/** Just enough IndexedDB for the queue: one store, requests that answer later. */
function fakeIndexedDb() {
  const request = (work: () => unknown, tx?: any) => {
    const req: any = {};
    queueMicrotask(() => {
      req.result = structuredClone(work());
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
    expect(stored()).toMatchObject([{ retryCount: 3, status: 'failed' }]);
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
    const held = new Set<string>();
    vi.stubGlobal('navigator', {
      locks: {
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
  const publish = () => finish(queue.publishQueue.publishWithRetry(post('Soup'), 'all', draft));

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
    await tick(10 * 60000);
    expect(stored()).toMatchObject([{ status: 'failed' }]);
    expect(h.published).not.toHaveBeenCalled();
  });

  it('sent on the first try: the page deletes it', async () => {
    signIn(alice, ALICE);
    expect(await publish()).toMatchObject({ success: true });
    await tick(60000);
    expect(h.published).not.toHaveBeenCalled();
  });
});
