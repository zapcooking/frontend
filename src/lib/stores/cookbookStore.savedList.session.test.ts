import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

/**
 * Session rules for Saved-list edits:
 * - a key generated in this browser (signup) can save without enough answers;
 *   its lists are still read, because another app can have made one since;
 * - the app-wide store never builds an edit on another account's lists
 *   (an in-place sign-in can switch accounts under it).
 */

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const NOS = 'wss://nos.lol';
const PRIMAL = 'wss://relay.primal.net';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable<unknown>(null),
    userPublickey: writable(''),
    ensureNdkConnected: vi.fn(async () => {}),
    getCurrentRelays: () => [NOS, PRIMAL]
  };
});
vi.mock('$lib/nip65Routing', () => ({
  listRelayUrls: vi.fn(async () => [NOS, PRIMAL]),
  listRelayUrlsFrom: vi.fn(async () => [NOS, PRIMAL]),
  getOwnWriteRelays: vi.fn(async () => []),
  listRelaySet: vi.fn(async () => undefined),
  relaySetForUrls: vi.fn(async () => undefined),
  outboxRelaySet: vi.fn(async () => undefined)
}));
vi.mock('$lib/relayListCache', () => ({
  relayListCache: { get: vi.fn(async () => ({ read: ['wss://read-only.example'], write: [] })) }
}));
vi.mock('$lib/connectionMonitor', () => ({
  isCurrentlyOnline: vi.fn(() => true),
  onConnect: vi.fn(() => () => {})
}));
vi.mock('$lib/offlineStorage', () => ({
  offlineStorage: {
    getAllCookbooks: vi.fn(async () => []),
    saveCookbook: vi.fn(async () => {}),
    getPendingOperations: vi.fn(async () => []),
    markCookbookSynced: vi.fn(async () => {}),
    queueOperation: vi.fn(async () => {}),
    getQueueStatus: vi.fn(async () => ({ pending: 0, failed: 0 }))
  }
}));

import { ndk, userPublickey } from '$lib/nostr';
import { relaySetForUrls } from '$lib/nip65Routing';
import { relayListCache } from '$lib/relayListCache';
import { offlineStorage } from '$lib/offlineStorage';
import {
  cookbookStore,
  DEFAULT_LIST_ID,
  LIST_SAVE_UNCONFIRMED_MESSAGE,
  SAVED_LIST_UNCONFIRMED_MESSAGE
} from './cookbookStore';
import { markFreshAccount, __resetSavedListSessionForTests } from '$lib/savedList';

const recipe = (d: string) =>
  ({ kind: 30023, pubkey: 'c'.repeat(64), replaceableDTag: () => d }) as unknown as NDKEvent;
const aTag = (d: string) => `30023:${'c'.repeat(64)}:${d}`;

let query: ReturnType<typeof vi.fn>;
let published: { tags: string[][] }[] = [];
let lastContent = '';

beforeEach(() => {
  vi.clearAllMocks();
  __resetSavedListSessionForTests();
  cookbookStore.reset();
  ndk.set({ subscribe: vi.fn() } as unknown as NDK);
  published = [];
  // List edits sign before publishing (signWithin): sign as the signed-in member.
  vi.spyOn(NDKEvent.prototype, 'sign').mockImplementation(async function (this: NDKEvent) {
    this.pubkey = get(userPublickey);
    this.sig = 'sig';
    return 'sig';
  });
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    published.push({ tags: this.tags.map((t) => [...t]) });
    lastContent = this.content;
    return new Set() as never;
  });
  query = vi.fn(async (url: string) => ({ url, ok: true, list: null }));
  cookbookStore.__setSavedListQueryForTests(query);
});

afterEach(() => {
  vi.restoreAllMocks();
  cookbookStore.__setSavedListQueryForTests(undefined);
});

describe('fresh account (key generated this session)', () => {
  it('first save needs no answers and publishes one event with the recipe', async () => {
    userPublickey.set(A);
    markFreshAccount(A);
    query.mockImplementation(async (url: string) => ({ url, ok: false, list: null }));

    const result = await cookbookStore.saveToDefaultList(recipe('r1'));

    expect(result).toEqual({ ok: true, changed: true, added: 1 });
    expect(published).toHaveLength(1);
    expect(published[0].tags).toContainEqual(['a', aTag('r1')]);
  });

  it('later saves build on what this session published', async () => {
    userPublickey.set(A);
    markFreshAccount(A);

    query.mockImplementation(async (url: string) => ({ url, ok: false, list: null }));
    await cookbookStore.saveToDefaultList(recipe('r1'));
    await cookbookStore.saveToDefaultList(recipe('r2'));

    const last = published[published.length - 1].tags.filter((t) => t[0] === 'a').map((t) => t[1]);
    expect(last).toEqual([aTag('r1'), aTag('r2')]);
  });

  it("saves when its write relays can't be found either", async () => {
    userPublickey.set(A);
    markFreshAccount(A);
    query.mockImplementation(async (url: string) => ({ url, ok: false, list: null }));
    vi.mocked(relayListCache.get).mockResolvedValueOnce(null as never);
    expect((await cookbookStore.saveToDefaultList(recipe('r1'))).ok).toBe(true);
    expect(vi.mocked(relaySetForUrls).mock.lastCall?.[1]).toEqual([NOS, PRIMAL]);
  });

  for (const id of [DEFAULT_LIST_ID, 'weeknights']) {
    const entries = () =>
      published[published.length - 1].tags.filter((t) => t[0] === 'a').map((t) => t[1]);
    const listOn = (recipes: string[]) => ({
      id: 'phone',
      pubkey: A,
      kind: 30001,
      created_at: 1000,
      tags: [['d', id], ...recipes.map((r) => ['a', aTag(r)])],
      content: ''
    });

    it(`keeps a list made in another app since: ${id}`, async () => {
      userPublickey.set(A);
      markFreshAccount(A);
      // Too few answers for anyone else, but one has the list.
      query.mockImplementation(async (url: string) => ({
        url,
        ok: url === NOS,
        list: url === NOS ? listOn(['phone']) : null
      }));
      await cookbookStore.editList(id, { add: [aTag('r1')] });
      expect(entries()).toEqual([aTag('phone'), aTag('r1')]);
    });

    it(`keeps a first change that couldn't be confirmed: ${id}`, async () => {
      userPublickey.set(A);
      markFreshAccount(A);
      const silent = async (url: string) => ({ url, ok: false, list: null });
      query.mockImplementation(silent);
      vi.mocked(NDKEvent.prototype.publish).mockRejectedValueOnce(new Error('no OK'));
      const first =
        id === DEFAULT_LIST_ID
          ? cookbookStore.editList(id, { add: [aTag('r1')] }).then((r) => r.ok || r.message)
          : cookbookStore.createList('Weeknights').catch((e) => e.message);
      expect(await first).toBe(LIST_SAVE_UNCONFIRMED_MESSAGE);
      // It may be on a relay: nothing goes over it until they answer.
      expect((await cookbookStore.editList(id, { add: [aTag('r2')] })).ok).toBe(false);
      expect(published).toHaveLength(0);

      query.mockImplementation(async (url: string) => ({ url, ok: true, list: listOn(['r1']) }));
      await cookbookStore.editList(id, { add: [aTag('r2')] });
      expect(entries()).toEqual([aTag('r1'), aTag('r2')]);
      // Confirmed by now: later changes need no answers again.
      query.mockImplementation(silent);
      expect((await cookbookStore.editList(id, { add: [aTag('r3')] })).ok).toBe(true);
      expect(entries()).toHaveLength(3);
    });
  }

  it('a change found on a relay afterwards counts as confirmed', async () => {
    userPublickey.set(A);
    markFreshAccount(A);
    const saved = { id: 'found', pubkey: A, created_at: 4e9, tags: [['a', aTag('r1')]], content: '' };
    vi.mocked(NDKEvent.prototype.publish).mockImplementationOnce(async () => {
      query.mockImplementation(async (url: string) => ({ url, ok: true, list: saved }));
      throw new Error('no OK');
    });
    expect((await cookbookStore.saveToDefaultList(recipe('r1'))).ok).toBe(true);
    query.mockImplementation(async (url: string) => ({ url, ok: false, list: null }));
    expect((await cookbookStore.saveToDefaultList(recipe('r2'))).ok).toBe(true);
  });

  it('an account signed in with an existing key is not fresh: the read runs', async () => {
    userPublickey.set(B);
    await cookbookStore.saveToDefaultList(recipe('r1'));
    expect(query).toHaveBeenCalled();
  });
});

describe('account switch under the app-wide store', () => {
  it("never builds B's list on A's", async () => {
    userPublickey.set(A);
    markFreshAccount(A);
    await cookbookStore.saveToDefaultList(recipe('a-only'));
    expect(get(cookbookStore).lists.find((l) => l.id === DEFAULT_LIST_ID)?.recipes).toEqual([
      aTag('a-only')
    ]);

    userPublickey.set(B);
    await cookbookStore.saveToDefaultList(recipe('b1'));

    const bList = published[published.length - 1].tags.filter((t) => t[0] === 'a').map((t) => t[1]);
    expect(bList).toEqual([aTag('b1')]);
    expect(get(cookbookStore).lists.find((l) => l.id === DEFAULT_LIST_ID)?.recipes).toEqual([
      aTag('b1')
    ]);
  });
});

describe('visible failure', () => {
  it('an incomplete read returns the "nothing was changed" message', async () => {
    userPublickey.set(B);
    query.mockImplementation(async (url: string) => ({ url, ok: false, list: null }));

    const result = await cookbookStore.saveToDefaultList(recipe('r1'));

    expect(result).toEqual({ ok: false, message: SAVED_LIST_UNCONFIRMED_MESSAGE });
    expect(published).toHaveLength(0);
  });

  it('a relay refusing the publish is a failure, not a silent "saved"', async () => {
    userPublickey.set(B);
    vi.mocked(NDKEvent.prototype.publish).mockRejectedValueOnce(
      new Error('Not enough relays received the event')
    );

    const result = await cookbookStore.saveToDefaultList(recipe('r1'));

    expect(result.ok).toBe(false);
    expect(get(cookbookStore).lists.find((l) => l.id === DEFAULT_LIST_ID)).toBeUndefined();
  });
});

// ── #869 review: account races and incomplete cached copies ──────────

const cached = (
  pubkey: string,
  recipes: string[],
  extra: { eventContent?: string; created?: number } = {}
) => ({
  id: DEFAULT_LIST_ID,
  pubkey,
  data: {
    id: DEFAULT_LIST_ID,
    naddr: 'naddr1x',
    title: 'Saved',
    recipeCount: recipes.length,
    recipes,
    createdAt: extra.created ?? 1700000900,
    isDefault: true,
    eventTags: [['d', DEFAULT_LIST_ID], ['title', 'Saved'], ...recipes.map((a) => ['a', a])],
    eventPubkey: pubkey,
    eventCreatedAt: extra.created ?? 1700000900,
    eventId: `cached-${pubkey.slice(0, 4)}`,
    ...('eventContent' in extra ? { eventContent: extra.eventContent } : {})
  },
  lastSynced: 0,
  pendingChanges: false,
  localVersion: 1
});

describe('a load for account A never lands after B took over', () => {
  it("drops A's IndexedDB lists that arrive after the switch", async () => {
    let release!: (v: unknown) => void;
    vi.mocked(offlineStorage.getAllCookbooks).mockImplementationOnce(
      () => new Promise((r) => (release = r)) as never
    );
    ndk.set({ subscribe: vi.fn(() => ({ on: vi.fn(), stop: vi.fn() })) } as unknown as NDK);
    userPublickey.set(A);
    const loading = cookbookStore.load();

    userPublickey.set(B);
    markFreshAccount(B);
    await cookbookStore.saveToDefaultList(recipe('b1')); // B takes over the store
    release([cached(A, [aTag('a-secret')])]);
    await loading;

    const saved = get(cookbookStore).lists.find((l) => l.id === DEFAULT_LIST_ID);
    expect(saved?.recipes).toEqual([aTag('b1')]);
  });
});

describe('a queued edit belongs to the account that asked for it', () => {
  it("A's queued save does not run as B after a switch", async () => {
    userPublickey.set(A);
    let releaseRead!: () => void;
    query.mockImplementationOnce(
      (url: string) =>
        new Promise((r) => (releaseRead = () => r({ url, ok: true, list: null }))) as never
    );
    const first = cookbookStore.saveToDefaultList(recipe('a1'));
    const second = cookbookStore.saveToDefaultList(recipe('a2'));
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));

    userPublickey.set(B);
    releaseRead();

    expect((await first).ok).toBe(false);
    expect((await second).ok).toBe(false);
    expect(published).toHaveLength(0);
  });
});

describe('an IndexedDB copy without its content is never an edit base', () => {
  it('builds on the relay copy (and keeps its encrypted content) over a newer legacy cache record', async () => {
    vi.mocked(offlineStorage.getAllCookbooks).mockResolvedValueOnce([
      cached(B, [aTag('stale')], { created: 1700000900 }) // legacy: no eventContent
    ] as never);
    ndk.set({ subscribe: vi.fn(() => ({ on: vi.fn(), stop: vi.fn() })) } as unknown as NDK);
    userPublickey.set(B);
    await cookbookStore.load();

    query.mockImplementation(async (url: string) => ({
      url,
      ok: true,
      list:
        url === NOS
          ? ({
              id: 'relay',
              pubkey: B,
              created_at: 1700000100,
              tags: [
                ['d', DEFAULT_LIST_ID],
                ['title', 'Saved'],
                ['a', aTag('r1')]
              ],
              content: 'nip44-private-items'
            } as never)
          : null
    }));

    await cookbookStore.saveToDefaultList(recipe('r2'));

    expect(published).toHaveLength(1);
    const last = published[0];
    expect(last.tags.filter((t) => t[0] === 'a').map((t) => t[1])).toEqual([
      aTag('r1'),
      aTag('r2')
    ]);
    expect(lastContent).toBe('nip44-private-items');
  });
});
