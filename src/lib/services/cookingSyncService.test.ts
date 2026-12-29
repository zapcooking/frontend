/** Two devices of one cook, with real encryption and signatures, and relays in memory. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';

const alice = generateSecretKey();
const A = getPublicKey(alice);
const B = getPublicKey(generateSecretKey());
const key = nip44.v2.utils.getConversationKey(alice, A);

const signer = vi.hoisted(() => ({ sign: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ signer }),
    userPublickey: writable(''),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/extensionRestore', () => ({
  whenExtensionRestored: async () => {},
  whenSignInRestored: vi.fn(async () => {})
}));
vi.mock('./ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  detectEncryptionMethod: vi.fn(() => 'nip44')
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { askAgain } from '$lib/askAgain';
import { readLocalItems, writeLocalItems } from '$lib/cookingSync/local';
import {
  COOKING_SYNC_D_TAG,
  COOKING_SYNC_KIND,
  emptyRecord,
  serializeRecord
} from '$lib/cookingSync/record';
import { cookingSyncStorageKey, readSync } from '$lib/cookingSync/storage';
import { decrypt, detectEncryptionMethod, encrypt } from '$lib/encryptionService';
import { keepersStorageKey, writeKeepers } from '$lib/keepers/keepers';
import { whenSignInRestored } from '$lib/extensionRestore';
import { kitchenProfileStorageKey, writeKitchenProfile } from '$lib/kitchenProfile/profile';
import { ndk, userPublickey } from '$lib/nostr';
import {
  answerFavorites,
  confirmReplace,
  confirmTurnOn,
  forgetCooking,
  forgetCookingHere,
  noteNow,
  replaceCookingRecord,
  startTurnOn,
  stopCookingEverywhere,
  stopCookingHere,
  syncCooking,
  type CookingItems
} from './cookingSyncService';
import { readOwnRecords } from './ownRecords';

const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;
const setNdk = (ndk as unknown as { set(v: unknown): void }).set;

interface Relay {
  name: string;
  events: Event[];
  refuse?: string;
}
let relays: Relay[];
let sent: Event[];
let reachable: boolean;
/** Our server's time. The device's own is `Date.now()`. */
let serverAhead: number | null;
/** Runs once, right after the next signature. */
let whileSigning: (() => void) | null;

const isRecord = (e: Event) => e.kind === COOKING_SYNC_KIND;
const newest = () =>
  relays
    .flatMap((r) => r.events)
    .filter(isRecord)
    .sort((x, y) => y.created_at - x.created_at || (x.id < y.id ? -1 : 1))[0];
const opened = (event = newest()) => JSON.parse(nip44.v2.decrypt(event.content, key));
const records = () => sent.filter(isRecord);

function fakeStorage() {
  const map = new Map<string, string>();
  const state = { full: false };
  return {
    state,
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (state.full) throw new DOMException('full', 'QuotaExceededError');
      map.set(k, String(v));
    },
    removeItem: (k: string) => void map.delete(k)
  };
}

const address = (d: string) => `30023:${'ab'.repeat(32)}:${d}`;
const [SOUP, STEW] = [address('secret-soup'), address('stew')];
const keeper = (a: string) => ({ a, hash: '1'.repeat(64), on: '2026-12-21' });

class Device {
  storage = fakeStorage();
  items: CookingItems = {
    storage: () => this.storage,
    read: (pk) => {
      const found = readLocalItems(this.storage, pk);
      return found && { ...found, autoMemory: this.auto };
    },
    write: (pk, items) => writeLocalItems(this.storage, pk, items),
    setAutoMemory: (_, value) => {
      this.auto = value;
      return true;
    },
    clear: (pk) => {
      this.storage.removeItem(kitchenProfileStorageKey(pk)!);
      this.storage.removeItem(keepersStorageKey(pk)!);
      return true;
    }
  };
  auto: 'on' | 'off' = 'on';

  /** Another browser: it doesn't hear what this one's tabs tell each other. */
  use() {
    setPubkey('');
    setPubkey(A);
    return this;
  }
  set(servings: number | undefined, favorites: string[], minutes?: number) {
    writeKitchenProfile(this.storage, A, {
      householdServings: servings,
      weeknightMaxMinutes: minutes
    });
    writeKeepers(this.storage, A, favorites.map(keeper));
    this.use();
    noteNow(this.items, A);
    return this;
  }
  has() {
    const { fields, favorites } = readLocalItems(this.storage, A)!;
    return {
      servings: fields.householdServings?.value,
      minutes: fields.weeknightMaxMinutes?.value,
      favorites: Object.keys(favorites).sort()
    };
  }
  sync = (again?: ReturnType<typeof askAgain>) => syncCooking(this.use().items, A, { again });
  mode() {
    const found = readSync(this.storage, A);
    return found.status === 'ok' ? found.stored.state.mode : 'never';
  }
  async turnOn(use: 'device' | 'synced' = 'device') {
    const start = await startTurnOn(this.use().items, A);
    if (start.status !== 'ready') throw new Error(start.status);
    const { differ } = start.plan.preview;
    return confirmTurnOn(this.items, A, start, {
      leaveOut: [],
      use: Object.fromEntries(differ.map((f) => [f, use]))
    });
  }
}

let clock = 1_800_000_000;
/** Time passes. */
const later = (seconds = 10) => vi.setSystemTime((clock += seconds) * 1000);

let one: Device;
let two: Device;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  later();
  relays = [
    { name: 'a', events: [] },
    { name: 'b', events: [] }
  ];
  [sent, reachable, serverAhead, whileSigning] = [[], true, 0, null];
  setNdk({ signer });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async () => {
    if (serverAhead === null) throw new TypeError('offline');
    return new Response(JSON.stringify({ now: clock + serverAhead }));
  });
  vi.mocked(readOwnRecords).mockImplementation(async () => {
    const event = reachable ? newest() : undefined;
    return {
      events: event ? [new NDKEvent(undefined, structuredClone(event))] : [],
      complete: reachable,
      enough: reachable,
      silent: [],
      deletedAt: new Map()
    };
  });
  vi.mocked(encrypt)
    .mockReset()
    .mockImplementation(async (_pk: string, text: string) => ({
      ciphertext: nip44.v2.encrypt(text, key),
      method: 'nip44'
    }));
  vi.mocked(decrypt)
    .mockReset()
    .mockImplementation(async (_pk: string, text: string) => nip44.v2.decrypt(text, key));
  signer.sign.mockReset().mockImplementation(async (event: Event) => {
    const { sig } = finalizeEvent({ ...event }, alice);
    whileSigning?.();
    whileSigning = null;
    return sig;
  });
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    const event = this.rawEvent() as Event;
    sent.push(event);
    const took = relays.filter((r) => reachable && !r.refuse);
    for (const relay of took) relay.events.push(event);
    if (!took.length) throw new Error('Not enough relays received the event');
    return new Set() as never;
  });
  [one, two] = [new Device(), new Device()];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('syncing', () => {
  it('test 22: nothing is read or sent when sync was never turned on', async () => {
    one.set(4, [SOUP]);
    expect(await one.sync()).toMatchObject({ mode: 'never', synced: false });
    expect(readOwnRecords).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    forgetCooking(one.items, A);
    await one.sync();
    expect(sent).toEqual([]);
  });

  it('test 1: a second device ends up with the same', async () => {
    one.set(4, [SOUP]);
    expect(await one.turnOn()).toMatchObject({ status: 'on', result: { synced: true } });
    later();
    two.set(2, [STEW]);
    await two.turnOn('synced');
    later();
    await one.sync();
    const both = { servings: 4, favorites: [SOUP, STEW] };
    expect(one.has()).toMatchObject(both);
    expect(two.has()).toMatchObject(both);
  });

  it('test 19: only two tags, and nothing readable', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    expect(sent).toHaveLength(1);
    expect(sent[0].tags).toEqual([
      ['d', COOKING_SYNC_D_TAG],
      ['client', 'Zap Cooking']
    ]);
    expect(JSON.stringify(sent[0])).not.toMatch(/soup|household|30023/);
  });

  it('tests 2 and 8: both devices’ changes are kept, also when one save hid the other', async () => {
    one.set(4, []);
    await one.turnOn();
    later();
    await two.turnOn();
    later();
    two.set(4, [STEW], 30);
    one.set(6, [SOUP]);
    await one.sync();
    const hidden = newest();
    for (const r of relays) r.events = r.events.filter((e) => e !== hidden);
    await two.sync();
    later();
    await one.sync();
    await two.sync();
    for (const d of [one, two]) {
      expect(d.has()).toEqual({ servings: 6, minutes: 30, favorites: [SOUP, STEW] });
    }
  });

  it('tests 5 and 9: a removal reaches the other, and an old version does not undo it', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    const old = newest();
    await two.turnOn();
    later();
    one.set(4, []);
    await one.sync();
    await two.sync();
    expect(two.has().favorites).toEqual([]);
    for (const r of relays) r.events = [old];
    await two.sync();
    expect(two.has().favorites).toEqual([]);
    await one.sync();
    expect(one.has().favorites).toEqual([]);
  });

  it('saves again only when something changed', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    for (let i = 0; i < 5; i++) {
      later();
      expect(await one.sync()).toMatchObject({ synced: true });
    }
    expect(sent).toHaveLength(1);
  });

  it('test 7d: asks the signer once for the same record, also with sync off', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    stopCookingHere(two.items, A);
    later();
    one.set(5, [SOUP]);
    await one.sync();
    vi.mocked(decrypt).mockClear();
    for (let i = 0; i < 5; i++) await two.sync();
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('a record another device saved meanwhile is taken in before this one goes out', async () => {
    one.set(4, []);
    await one.turnOn();
    await two.turnOn();
    later();
    two.set(4, [STEW]);
    await two.sync();
    const theirs = newest();
    for (const r of relays) r.events = r.events.filter((e) => e !== theirs);
    one.set(4, [SOUP]);
    whileSigning = () => relays[0].events.push(theirs);
    expect(await one.sync()).toMatchObject({ synced: true });
    expect(Object.keys(opened().favorites).sort()).toEqual([SOUP, STEW]);
  });
});

describe('relays', () => {
  it('one refuses because the account does not pay, another saves: synced, no problem', async () => {
    relays[0].refuse = 'restricted: sign up to write events to this relay';
    one.set(4, [SOUP]);
    const { result } = (await one.turnOn()) as Extract<
      Awaited<ReturnType<Device['turnOn']>>,
      { status: 'on' }
    >;
    expect(result.synced).toBe(true);
    expect(result.problem).toBeUndefined();
    later();
    await two.turnOn();
    expect(two.has()).toMatchObject({ servings: 4, favorites: [SOUP] });
  });

  it('every relay refuses: nothing is lost, it says so, and it goes out later', async () => {
    one.set(4, []);
    await one.turnOn();
    later();
    for (const r of relays) r.refuse = 'restricted';
    one.set(4, [SOUP]);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'notSaved' });
    expect(one.has()).toMatchObject({ servings: 4, favorites: [SOUP] });
    for (const r of relays) delete r.refuse;
    later();
    expect(await one.sync()).toMatchObject({ synced: true });
    expect(Object.keys(opened().favorites)).toEqual([SOUP]);
  });

  it('test 10: relays that do not answer are not an empty record', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    later();
    reachable = false;
    one.set(5, [SOUP]);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'unreachable' });
    expect(one.has()).toMatchObject({ servings: 5, favorites: [SOUP] });
    expect(sent).toHaveLength(1);
    expect(await startTurnOn(two.use().items, A)).toEqual({
      status: 'stopped',
      problem: 'unreachable'
    });
  });

  it('ignores a record whose signature is wrong', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    later();
    const forged = { ...newest(), created_at: clock, content: newest().content.slice(0, -4) };
    relays[0].events.push(forged);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'unreachable' });
    expect(one.has()).toMatchObject({ servings: 4, favorites: [SOUP] });
  });

  it('test 14b: a record dated a day ahead is not blamed on this clock', async () => {
    one.set(4, []);
    await one.turnOn();
    const ahead = finalizeEvent(
      {
        kind: COOKING_SYNC_KIND,
        created_at: clock + 86400,
        tags: sent[0].tags,
        content: sent[0].content
      },
      alice
    );
    relays[0].events.push(ahead);
    for (const r of relays) r.refuse = 'invalid: created_at too far in the future';
    one.set(5, []);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'recordAhead' });
    expect(one.has().servings).toBe(5);
  });
});

describe('forgetting and stopping', () => {
  const both = async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    later();
    sent.length = 0;
  };

  it('test 6: a forget clears the other device, whatever its clock said', async () => {
    await both();
    vi.setSystemTime((clock + 86400) * 1000);
    two.set(8, [SOUP, STEW]);
    vi.setSystemTime(clock * 1000);
    expect(forgetCooking(one.use().items, A)).toBe(true);
    expect(one.has()).toMatchObject({ servings: undefined, favorites: [] });
    await one.sync();
    expect(await two.sync()).toMatchObject({ forgotten: true, mode: 'on' });
    await one.sync();
    for (const d of [one, two]) {
      expect(d.has()).toEqual({ servings: undefined, minutes: undefined, favorites: [] });
    }
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
  });

  it('asks for the old version to be deleted, by id and never by address', async () => {
    await both();
    const old = newest().id;
    forgetCooking(one.use().items, A);
    await one.sync();
    const [deletion, ...more] = sent.filter((e) => e.kind === 5);
    expect(more).toEqual([]);
    expect(deletion.tags).toEqual([
      ['e', old],
      ['k', '30078']
    ]);
  });

  it('nothing of what was forgotten stays in what this device remembers', async () => {
    await both();
    forgetCooking(one.use().items, A);
    expect(one.storage.map.get(cookingSyncStorageKey(A)!)).not.toMatch(/soup|household/);
    await one.sync();
    await two.sync();
    expect(two.storage.map.get(cookingSyncStorageKey(A)!)).not.toMatch(/soup|household/);
  });

  it('a forget made offline goes out later, and test 18: automatic memory stays off', async () => {
    await both();
    one.auto = 'off';
    noteNow(one.use().items, A);
    reachable = false;
    forgetCooking(one.items, A);
    expect(await one.sync()).toMatchObject({ problem: 'unreachable' });
    reachable = true;
    await one.sync();
    expect(opened()).toMatchObject({ favorites: {}, autoMemory: { value: 'off' } });
    expect(await two.sync()).toMatchObject({ forgotten: true });
    expect(two.auto).toBe('off');
  });

  it('test 7: a stop leaves every device with what it has', async () => {
    await both();
    two.set(4, [SOUP, STEW]);
    stopCookingEverywhere(one.use().items, A);
    await one.sync();
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
    expect(await two.sync()).toMatchObject({ stopped: true, mode: 'stopped' });
    expect(one.has().favorites).toEqual([SOUP]);
    expect(two.has().favorites).toEqual([SOUP, STEW]);
    const count = sent.length;
    await two.sync();
    expect(sent).toHaveLength(count);
  });

  it('a forget while a save is being signed keeps that save from going out', async () => {
    await both();
    one.set(4, [SOUP, STEW]);
    whileSigning = () => void forgetCooking(one.items, A);
    await one.sync();
    expect(records().every((e) => Object.keys(opened(e).favorites).length === 0)).toBe(true);
    expect(opened().forgets).toHaveLength(1);
  });

  it('goes out while the clock is wrong, and other changes do not', async () => {
    await both();
    serverAhead = -600;
    one.set(9, [SOUP]);
    expect(await one.sync()).toMatchObject({ problem: 'clock', synced: false });
    expect(sent).toEqual([]);
    forgetCooking(one.items, A);
    one.set(7, []);
    expect(await one.sync()).toMatchObject({ problem: 'clock' });
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
    expect(opened().forgets).toHaveLength(1);
    serverAhead = null;
    stopCookingEverywhere(one.items, A);
    expect(await one.sync()).toMatchObject({ mode: 'stopped' });
    expect(opened().stops).toHaveLength(1);
  });
});

describe('the signer and the account', () => {
  it('one that says no is not asked again until the cook taps', async () => {
    one.set(4, []);
    await one.turnOn();
    await two.turnOn();
    later();
    one.set(5, []);
    await one.sync();
    vi.mocked(decrypt).mockClear().mockRejectedValueOnce(new Error('User rejected the request'));
    expect(await two.sync()).toMatchObject({ synced: false, problem: 'locked' });
    expect(await two.sync()).toMatchObject({ synced: false });
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(two.has().servings).toBe(4);
    expect(await two.sync(askAgain())).toMatchObject({ synced: true });
    expect(two.has().servings).toBe(5);
  });

  it('test 11: a record that cannot be opened: replace it', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    later();
    const junk = nip44.v2.encrypt('not a record', key);
    const tags = sent[0].tags;
    relays[0].events.push(
      finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content: junk }, alice)
    );
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'unreadable' });
    expect(await replaceCookingRecord(one.items, A)).toMatchObject({ synced: true });
    expect(Object.keys(opened().favorites)).toEqual([SOUP]);
    expect(await two.sync()).toMatchObject({ stopped: true });
    expect(two.has().favorites).toEqual([SOUP]);
    expect(await one.sync()).toMatchObject({ mode: 'on', synced: true });
  });

  for (const auto of ['on', 'off'] as const) {
    it(`replacing it while syncing leaves automatic memory ${auto}`, async () => {
      one.auto = auto;
      one.set(4, [SOUP]);
      await one.turnOn();
      later();
      const content = nip44.v2.encrypt('not a record', key);
      const tags = sent[0].tags;
      relays[0].events.push(
        finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content }, alice)
      );
      expect(await one.sync()).toMatchObject({ synced: false, problem: 'unreadable' });
      expect(await replaceCookingRecord(one.items, A)).toMatchObject({ synced: true });
      expect([opened().autoMemory.value, one.auto]).toEqual([auto, auto]);
    });
  }

  it('test 12: a newer app’s record is not changed', async () => {
    one.set(4, []);
    await one.turnOn();
    later();
    const text = serializeRecord(emptyRecord()).replace('"schemaVersion":1', '"schemaVersion":2');
    const content = nip44.v2.encrypt(text, key);
    const tags = sent[0].tags;
    relays[0].events.push(
      finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content }, alice)
    );
    one.set(5, []);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'newer' });
    expect(sent).toHaveLength(1);
    expect(one.has().servings).toBe(5);
  });

  it('test 21: nothing is sent after switching accounts', async () => {
    one.set(4, []);
    await one.turnOn();
    one.set(5, []);
    whileSigning = () => setPubkey(B);
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'account' });
    expect(sent).toHaveLength(1);
    expect(forgetCooking(one.items, A)).toBe(false);
  });

  it('an account that cannot sign does not sync', async () => {
    setNdk({});
    one.set(4, []);
    expect(await startTurnOn(one.items, A)).toEqual({ status: 'stopped', problem: 'account' });
    expect(readOwnRecords).not.toHaveBeenCalled();
  });

  it('after a reload, waits for the signer instead of saying the account cannot sign', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    later();
    two.set(6, [SOUP]);
    await two.sync();
    setNdk({});
    let arrive = () => {};
    vi.mocked(whenSignInRestored).mockReturnValueOnce(new Promise<void>((done) => (arrive = done)));
    const syncing = one.sync();
    await new Promise((r) => setTimeout(r, 0));
    setNdk({ signer });
    arrive();
    expect(await syncing).toMatchObject({ synced: true });
    expect(one.has().servings).toBe(6);
  });

  it('turning it on waits for the signer too', async () => {
    one.set(4, []);
    setNdk({});
    vi.mocked(whenSignInRestored).mockImplementationOnce(async () => setNdk({ signer }));
    expect((await startTurnOn(one.items, A)).status).toBe('ready');
  });

  it('only sends NIP-44', async () => {
    one.set(4, []);
    vi.mocked(encrypt).mockResolvedValue({ ciphertext: 'x', method: 'nip04' });
    expect(await one.turnOn()).toMatchObject({ result: { synced: false, problem: 'locked' } });
    expect(sent).toEqual([]);
  });
});

describe('a signer that never answers', () => {
  let asked: number;
  const away = () => {
    asked++;
    return new Promise<never>(() => {});
  };
  let limits: (() => void)[];
  /** The signer has been asked, and its minute runs out. */
  const giveUp = async () => {
    while (!asked) await new Promise((r) => setImmediate(r));
    later(60);
    for (const end of limits.splice(0)) end();
  };
  const kinds = () => sent.map((e) => e.kind);

  beforeEach(async () => {
    [asked, limits] = [0, []];
    one.set(4, [SOUP]);
    await one.turnOn();
    later();
    const real = setTimeout;
    const held = (end: () => void, ms?: number) =>
      ms === 60_000 ? limits.push(end) : real(end, ms);
    vi.stubGlobal('setTimeout', held);
  });

  it('asks for NIP-44 only, with a minute for a remote signer', async () => {
    one.set(5, [SOUP]);
    await one.sync();
    expect(vi.mocked(encrypt).mock.lastCall?.slice(2)).toEqual([
      'nip44',
      { onlyNip44: true, remoteMs: 60_000 }
    ]);
  });

  it('says so after a minute, keeps the change, and Try again saves it', async () => {
    one.set(5, [SOUP]);
    signer.sign.mockImplementationOnce(away);
    const syncing = one.sync();
    await giveUp();
    expect(await syncing).toMatchObject({ synced: false, problem: 'locked', mode: 'on' });
    expect(one.has().servings).toBe(5);
    expect(records()).toHaveLength(1);
    expect(await one.sync(askAgain())).toMatchObject({ synced: true });
    expect(opened().fields.householdServings.value).toBe(5);
  });

  it('does not hold up what comes next: a sync, or turning it on', async () => {
    one.set(5, [SOUP]);
    signer.sign.mockImplementationOnce(away);
    const all = [one.sync(), syncCooking(one.items, A), startTurnOn(one.items, A)] as const;
    await giveUp();
    const [first, next, start] = await Promise.all(all);
    expect([first.problem, next.synced, start.status]).toEqual(['locked', true, 'ready']);
  });

  for (const [what, question] of [
    ['encrypt', encrypt],
    ['read', decrypt]
  ] as const) {
    it(`an ignored question to ${what} ends too, and the next sync runs`, async () => {
      if (what === 'read') await two.turnOn();
      const device = what === 'read' ? two : one;
      one.set(5, [SOUP]);
      if (what === 'read') await one.sync();
      vi.mocked(question).mockImplementationOnce(away);
      const syncing = device.sync();
      await giveUp();
      expect(await syncing).toMatchObject({ synced: false, problem: 'locked' });
      expect(await device.sync()).toMatchObject({ synced: true });
      expect(device.has().servings).toBe(5);
    });
  }

  it('a signature that comes too late is not sent, also after Try again', async () => {
    one.set(5, [SOUP]);
    let approve = () => {};
    signer.sign.mockImplementationOnce(
      (event: Event) =>
        new Promise((done) => {
          asked++;
          approve = () => done(finalizeEvent({ ...event }, alice).sig);
        })
    );
    const syncing = one.sync();
    await giveUp();
    await syncing;
    one.set(6, [SOUP]);
    const again = one.sync(askAgain());
    approve();
    expect(await again).toMatchObject({ synced: true });
    await new Promise((r) => setImmediate(r));
    expect(records()).toHaveLength(2);
    expect(opened().fields.householdServings.value).toBe(6);
  });

  it('a forget clears the device at once and goes out later', async () => {
    signer.sign.mockImplementationOnce(away);
    expect(forgetCooking(one.items, A)).toBe(true);
    const syncing = syncCooking(one.items, A);
    expect(one.has()).toMatchObject({ servings: undefined, favorites: [] });
    await giveUp();
    expect(await syncing).toMatchObject({ problem: 'locked' });
    expect(records()).toHaveLength(1);
    expect(await one.sync(askAgain())).toMatchObject({ synced: true });
    expect(opened().favorites).toEqual({});
    expect(opened().forgets).toHaveLength(1);
  });

  it('not asking to delete the old version is no problem', async () => {
    signer.sign.mockImplementation((event: Event) =>
      event.kind === 5 ? away() : Promise.resolve(finalizeEvent({ ...event }, alice).sig)
    );
    forgetCooking(one.items, A);
    const syncing = syncCooking(one.items, A);
    await giveUp();
    expect(await syncing).toMatchObject({ synced: true });
    expect((await syncing).problem).toBeUndefined();
    expect(kinds()).not.toContain(5);
  });

  it('a record in the older format is not opened', async () => {
    vi.mocked(detectEncryptionMethod).mockReturnValue('nip04');
    vi.mocked(decrypt).mockClear();
    expect((await startTurnOn(two.use().items, A)).status).toBe('replace');
    expect(decrypt).not.toHaveBeenCalled();
    vi.mocked(detectEncryptionMethod).mockReturnValue('nip44');
  });

  it('signed by another account: not sent', async () => {
    one.set(5, [SOUP]);
    signer.sign.mockImplementationOnce(
      async (event: Event) => finalizeEvent({ ...event }, generateSecretKey()).sig
    );
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'account' });
    expect(records()).toHaveLength(1);
  });
});

describe('something changes while the cook or the signer is busy', () => {
  const both = async () => {
    one.set(4, [SOUP, STEW]);
    await one.turnOn();
    await two.turnOn();
    later();
  };

  it('answering the favorites question changes nothing once sync has stopped', async () => {
    await both();
    const before = one.has();
    stopCookingEverywhere(two.use().items, A);
    await two.sync();
    later();
    await one.sync();
    expect(one.mode()).toBe('stopped');
    expect(answerFavorites(one.use().items, A, [SOUP])).toBe(false);
    expect(one.has()).toEqual(before);
    // Turned off in another tab.
    const here = two.has();
    await two.turnOn();
    stopCookingHere(two.items, A);
    expect(answerFavorites(two.items, A, [])).toBe(false);
    expect(two.has()).toEqual(here);
  });

  it('answering it does not write over a change that was not noted yet', async () => {
    await both();
    writeKeepers(one.use().storage, A, [keeper(SOUP)]);
    expect(answerFavorites(one.items, A, [])).toBe(true);
    expect(one.has().favorites).toEqual([SOUP]);
  });

  const unreadable = () => {
    const content = nip44.v2.encrypt('junk', key);
    const tags = sent[0].tags;
    relays[0].events.push(
      finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content }, alice)
    );
  };

  it('a forget while "Replace it" waits for the signer is kept', async () => {
    await both();
    unreadable();
    vi.mocked(decrypt).mockRejectedValueOnce(new Error('signer offline'));
    expect(await one.sync()).toMatchObject({ problem: 'locked' });
    vi.mocked(decrypt).mockImplementationOnce(async () => {
      forgetCooking(one.items, A);
      return 'junk';
    });
    expect(await replaceCookingRecord(one.items, A)).toMatchObject({ synced: true });
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
    expect(opened().forgets).toHaveLength(1);
    expect(one.has().favorites).toEqual([]);
  });
});

describe('sync turned off here, and relays no longer have the record', () => {
  it('can be turned on again, and tells the others what they missed', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    forgetCooking(one.items, A);
    await one.sync();
    stopCookingHere(one.items, A);
    for (const r of relays) r.events = [];
    later(400 * 86400);
    one.set(5, [STEW]);
    expect(await one.turnOn()).toMatchObject({ status: 'on', result: { synced: true } });
    expect(Object.keys(opened().favorites)).toEqual([STEW]);
    expect(opened().forgets).toHaveLength(1);
  });
});

describe('what stays readable in this browser', () => {
  const stored = () => one.storage.getItem(cookingSyncStorageKey(A)!)!;
  beforeEach(async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    later();
    expect(stored()).toMatch(/soup/);
  });

  it('nothing the cook forgot, after "On this device" with sync off', async () => {
    expect(forgetCookingHere(one.items, A)).toBe(false);
    expect(one.has().favorites).toEqual([SOUP]);
    stopCookingHere(one.use().items, A);
    expect(forgetCookingHere(one.items, A)).toBe(true);
    expect(stored()).not.toMatch(/soup|household/);
    const before = sent.length;
    await one.sync();
    // Another device saves a new version. It's opened here, for its lists only.
    two.set(6, [SOUP, STEW]);
    await two.sync();
    await one.sync();
    expect(stored()).not.toMatch(/soup|stew|household/);
    expect([one.has().favorites, sent.length]).toEqual([[], before + 1]);
  });

  it('turning sync on again still shows and keeps everything in the record', async () => {
    stopCookingHere(one.use().items, A);
    forgetCookingHere(one.items, A);
    await one.sync();
    vi.mocked(decrypt).mockClear();
    const start = await startTurnOn(one.use().items, A);
    if (start.status !== 'ready') throw new Error(start.status);
    expect(start.plan.preview.addsHere).toEqual(['fields.householdServings', `favorites.${SOUP}`]);
    await confirmTurnOn(one.items, A, start, { leaveOut: [], use: {} });
    expect(one.has()).toMatchObject({ servings: 4, favorites: [SOUP] });
    expect(Object.keys(opened().favorites)).toEqual([SOUP]);
    // Looking and confirming ask the signer once.
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('nothing the cook forgot, while a newer app’s record is the last one opened', async () => {
    const text = nip44.v2
      .decrypt(newest().content, key)
      .replace('"schemaVersion":1', '"schemaVersion":2');
    const content = nip44.v2.encrypt(text, key);
    const tags = sent[0].tags;
    relays[0].events.push(
      finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content }, alice)
    );
    expect(await one.sync()).toMatchObject({ problem: 'newer' });
    vi.mocked(decrypt).mockClear();
    reachable = false;
    forgetCooking(one.items, A);
    await one.sync();
    expect(stored()).not.toMatch(/soup|household/);
    reachable = true;
    later();
    // Still taken for a newer app's: only the lists replace it.
    expect(await one.sync()).toMatchObject({ mode: 'on' });
    expect(records().at(-1)!.id).toBe(newest().id);
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
    expect(opened().forgets).toHaveLength(1);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('nothing the cook forgot while a save was on its way', async () => {
    one.set(5, [SOUP, STEW]);
    const send = NDKEvent.prototype.publish;
    vi.spyOn(NDKEvent.prototype, 'publish').mockImplementationOnce(async function (this: NDKEvent) {
      const took = await send.call(this);
      forgetCooking(one.items, A);
      return took;
    });
    await one.sync();
    expect(stored()).not.toMatch(/soup|stew|household/);
  });
});

describe('this device’s storage', () => {
  it('full: a value that could not be stored is not taken for one the cook removed', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    await two.turnOn();
    later();
    one.set(4, [SOUP, STEW]);
    await one.sync();
    two.storage.state.full = true;
    expect(await two.sync()).toMatchObject({ synced: false, problem: 'storage' });
    two.storage.state.full = false;
    later();
    expect(await two.sync()).toMatchObject({ synced: true });
    expect(two.has().favorites).toEqual([SOUP, STEW]);
    expect(Object.keys(opened().favorites).sort()).toEqual([SOUP, STEW]);
  });

  it('preferences saved by a newer app are not taken for removed ones', async () => {
    one.set(4, [SOUP]);
    await one.turnOn();
    one.storage.setItem(keepersStorageKey(A)!, JSON.stringify({ v: 9, items: [] }));
    later();
    expect(await one.sync()).toMatchObject({ synced: false, problem: 'storage' });
    expect(sent).toHaveLength(1);
  });

  it('the goal and the swaps stay on the device, through a sync', async () => {
    writeKitchenProfile(one.storage, A, { householdServings: 4, dietaryGoal: { id: 'keto' } });
    await one.turnOn();
    await one.sync();
    expect(one.storage.getItem(kitchenProfileStorageKey(A)!)).toMatch(/keto/);
    expect(JSON.stringify(opened())).not.toMatch(/keto/);
    expect(one.storage.getItem(cookingSyncStorageKey(A)!)).not.toMatch(/keto/);
  });
});

it('the preview has to be looked at again when something changed since', async () => {
  one.set(4, [SOUP]);
  const start = await startTurnOn(one.use().items, A);
  if (start.status !== 'ready') throw new Error();
  one.set(4, [SOUP, STEW]);
  const choices = { leaveOut: [], use: {} };
  expect(await confirmTurnOn(one.items, A, start, choices)).toEqual({ status: 'changed' });
  expect([one.mode(), sent.length]).toEqual(['never', 0]);
  expect(answerFavorites(one.items, A, [])).toBe(false);
});

describe('turning sync on when the record makes no sense (design, section 9D)', () => {
  /** The newest version on relays, saved by something else. */
  const other = (text: string) => {
    const tags = sent.filter(isRecord)[0].tags;
    const content = nip44.v2.encrypt(text, key);
    relays[0].events.push(
      finalizeEvent({ kind: COOKING_SYNC_KIND, created_at: clock, tags, content }, alice)
    );
  };
  const ask = async (device: Device) => {
    const start = await startTurnOn(device.use().items, A, askAgain());
    if (start.status !== 'replace') throw new Error(start.status);
    return start;
  };
  const kept = (device: Device) => {
    const found = readSync(device.storage, A);
    if (found.status !== 'ok') throw new Error(found.status);
    return found.stored.state;
  };
  beforeEach(async () => {
    two.set(2, [STEW]);
    await two.turnOn();
    later();
    one.set(4, [SOUP]);
  });

  it('test 28: this device’s items replace it, and a syncing device keeps its own and asks', async () => {
    other('junk');
    const start = await ask(one);
    expect(Object.keys(start.items.favorites)).toEqual([SOUP]);
    expect(await confirmReplace(one.items, A, start)).toMatchObject({
      status: 'on',
      result: { synced: true }
    });
    // Looking and confirming ask the signer once.
    expect(decrypt).toHaveBeenCalledTimes(1);
    const record = opened();
    expect(record.fields.householdServings).toMatchObject({ value: 4, at: clock });
    expect(Object.keys(record.favorites)).toEqual([SOUP]);
    expect([record.autoMemory.value, one.auto]).toEqual(['off', 'off']);
    expect(await two.sync()).toMatchObject({ stopped: true, mode: 'stopped' });
    expect(two.has()).toMatchObject({ servings: 2, favorites: [STEW] });
    // Not stopped by its own stop, and nothing is left to send.
    const before = sent.length;
    expect(await one.sync()).toMatchObject({ mode: 'on', synced: true });
    expect(sent).toHaveLength(before);
  });

  it('test 29: looking sends and changes nothing', async () => {
    other('junk');
    const before = [...one.storage.map];
    await ask(one);
    expect([sent.length, [...one.storage.map], one.auto]).toEqual([1, before, 'on']);
  });

  it('test 30: not offered when it was not unlocked, cannot be found or is a newer app’s', async () => {
    other('junk');
    vi.mocked(decrypt).mockRejectedValueOnce(new Error('invalid MAC'));
    const start = () => startTurnOn(one.use().items, A, askAgain());
    expect(await start()).toEqual({ status: 'stopped', problem: 'locked' });
    reachable = false;
    expect(await start()).toEqual({ status: 'stopped', problem: 'unreachable' });
    reachable = true;
    later();
    other(serializeRecord(emptyRecord()).replace('"schemaVersion":1', '"schemaVersion":2'));
    expect(await start()).toEqual({ status: 'stopped', problem: 'newer' });
  });

  it('a syncing device whose signer said no may not replace it either', async () => {
    other('junk');
    vi.mocked(decrypt).mockRejectedValue(new Error('User rejected'));
    expect(await two.sync()).toMatchObject({ problem: 'locked' });
    expect(await two.sync()).toMatchObject({ problem: 'locked' });
    expect(await replaceCookingRecord(two.items, A)).toMatchObject({ problem: 'locked' });
    expect(sent).toHaveLength(1);
  });

  for (const when of ['before', 'during']) {
    it(`test 31: a version that arrives ${when} the save is not replaced`, async () => {
      const good = nip44.v2.decrypt(newest().content, key);
      other('junk');
      const start = await ask(one);
      const arrives = () => {
        later();
        other(good);
      };
      if (when === 'before') arrives();
      else whileSigning = arrives;
      expect(await confirmReplace(one.items, A, start)).toEqual({ status: 'changed' });
      expect([sent.length, one.mode(), one.auto]).toEqual([1, 'never', 'on']);
      expect(await startTurnOn(one.use().items, A)).toMatchObject({ status: 'ready' });
    });
  }

  for (const mode of ['off', 'stopped']) {
    it(`test 32: the same where sync is ${mode}`, async () => {
      await one.turnOn();
      forgetCooking(one.items, A);
      await one.sync();
      if (mode === 'off') stopCookingHere(one.use().items, A);
      else {
        stopCookingEverywhere(one.use().items, A);
        await one.sync();
      }
      const { forgets, stops } = kept(one);
      expect(forgets).toHaveLength(1);
      one.set(5, [SOUP]);
      later();
      other('junk');
      expect(await confirmReplace(one.items, A, await ask(one))).toMatchObject({ status: 'on' });
      expect(opened()).toMatchObject({ forgets, fields: { householdServings: { value: 5 } } });
      expect(opened().stops).toHaveLength(stops.length + 1);
      for (const id of stops) expect(opened().stops).toContain(id);
      expect(kept(one)).toMatchObject({ mode: 'on', unsentIds: [], unsent: {} });
    });
  }

  it('nothing changes here when no relay takes it', async () => {
    other('junk');
    const start = await ask(one);
    for (const relay of relays) relay.refuse = 'blocked';
    expect(await confirmReplace(one.items, A, start)).toEqual({
      status: 'stopped',
      problem: 'notSaved'
    });
    expect([one.mode(), one.auto]).toEqual(['never', 'on']);
  });

  it('a change here while the signer is asking has to be looked at again', async () => {
    other('junk');
    const start = await ask(one);
    whileSigning = () => writeKeepers(one.storage, A, []);
    expect(await confirmReplace(one.items, A, start)).toEqual({ status: 'changed' });
    expect([sent.length, one.mode()]).toEqual([1, 'never']);
  });

  it('a forget while a syncing device sends the new record is kept, and goes out next', async () => {
    other('junk');
    await two.sync();
    const send = NDKEvent.prototype.publish;
    vi.spyOn(NDKEvent.prototype, 'publish').mockImplementationOnce(async function (this: NDKEvent) {
      const took = await send.call(this);
      forgetCooking(two.items, A);
      return took;
    });
    await replaceCookingRecord(two.items, A);
    expect(two.has().favorites).toEqual([]);
    expect(two.storage.getItem(cookingSyncStorageKey(A)!)).not.toMatch(/stew|household/);
    later();
    expect(await two.sync()).toMatchObject({ mode: 'on', synced: true });
    expect(opened()).toMatchObject({ fields: {}, favorites: {} });
    expect(opened().forgets).toHaveLength(1);
  });

  it('a syncing device that is turned off while it replaces the record stays off', async () => {
    other('junk');
    await two.sync();
    const send = NDKEvent.prototype.publish;
    vi.spyOn(NDKEvent.prototype, 'publish').mockImplementationOnce(async function (this: NDKEvent) {
      const took = await send.call(this);
      stopCookingHere(two.items, A);
      return took;
    });
    await replaceCookingRecord(two.items, A);
    expect(two.mode()).toBe('off');
  });
});
