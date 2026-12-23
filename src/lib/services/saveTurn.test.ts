/** Turns and messages between tabs, by themselves. With the stores: twoTabs.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type NDK from '@nostr-dev-kit/ndk';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event
} from 'nostr-tools';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { userPublickey: writable('') };
});
vi.mock('nostr-tools', async (original: () => Promise<typeof import('nostr-tools')>) => {
  const real = await original();
  return { ...real, verifyEvent: vi.fn(real.verifyEvent) };
});
vi.mock('./ownRecords', () => ({ readOwnRecords: vi.fn() }));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { userPublickey } from '$lib/nostr';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { readOwnRecords } from './ownRecords';
import { inTurn, readBeforeSave, tellTabs } from './saveTurn';

const alice = generateSecretKey();
const bob = generateSecretKey();
const A = getPublicKey(alice);
const B = getPublicKey(bob);
const ndk = {} as NDK;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;
const NONE = { events: [], complete: true, enough: true, silent: [], deletedAt: new Map() };

let ahead = 1_760_000_000;
const save = (dTag: string, secret = alice): Event =>
  finalizeEvent(
    { kind: 30078, created_at: ++ahead, tags: [['d', dTag]], content: `${ahead}` },
    secret
  );
const found = async (dTag: string) => (await readBeforeSave(ndk, A, 30078, dTag)).event?.id;
/** Another tab. */
let other: BroadcastChannel;
const heard: any[] = [];
const say = async (message: unknown) => {
  other.postMessage(message);
  await wait(30);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const storage = fakeKeptStorage();

beforeEach(async () => {
  vi.mocked(readOwnRecords).mockReset().mockResolvedValue(NONE);
  vi.stubGlobal('navigator', { locks: storage.locks });
  setPubkey(A);
  heard.length = 0;
  other = new BroadcastChannel('zapcooking-saves');
  other.onmessage = ({ data }: MessageEvent) => void heard.push(data);
  await inTurn(A, 'listening', async () => {});
  await wait(30);
  heard.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  other.close();
  setPubkey('');
  vi.unstubAllGlobals();
});

describe('a save from another tab', () => {
  it('is found, also when relays have an older one', async () => {
    const [older, newer] = [save('pantry'), save('pantry')];
    vi.mocked(readOwnRecords).mockResolvedValue({ ...NONE, events: [new NDKEvent(ndk, older)] });
    await say({ save: newer });
    expect(await found('pantry')).toBe(newer.id);
  });

  it('does not hide a newer one on relays, and an older one does not replace it', async () => {
    const [oldest, middle, newest] = [save('pantry'), save('pantry'), save('pantry')];
    await say({ save: middle });
    await say({ save: oldest });
    expect(await found('pantry')).toBe(middle.id);
    vi.mocked(readOwnRecords).mockResolvedValue({ ...NONE, events: [new NDKEvent(ndk, newest)] });
    expect(await found('pantry')).toBe(newest.id);
  });

  it('is ignored with a bad signature, or changed after signing', async () => {
    const good = save('pantry');
    await say({
      save: { ...good, sig: good.sig.replace(/^../, (c) => (c === '00' ? '11' : '00')) }
    });
    await say({ save: { ...good, content: 'other' } });
    await say({ save: null });
    await say({ save: { pubkey: A } });
    expect(await found('pantry')).toBeUndefined();
  });

  it('has its signature checked once, however many tabs answer with it', async () => {
    const theirs = save('pantry');
    vi.mocked(verifyEvent).mockClear();
    for (let i = 0; i < 3; i++) await say({ save: theirs });
    expect(verifyEvent).toHaveBeenCalledTimes(1);
  });

  it('is ignored from another account, and only used for the same pantry, list or week', async () => {
    await say({ save: save('pantry', bob) });
    await say({ save: save('grocery-a') });
    await say({ save: save('mealplan-2026-W29') });
    for (const dTag of ['pantry', 'grocery-b', 'mealplan-2026-W30']) {
      expect(await found(dTag)).toBeUndefined();
    }
  });

  it('is forgotten when signing out, and none is used or passed on after that', async () => {
    await say({ save: save('pantry') });
    setPubkey('');
    await say({ save: save('grocery-a') });
    await say({ ask: 'pantry', pubkey: A });
    tellTabs(new NDKEvent(ndk, save('pantry')));
    await wait(30);
    expect(heard).toEqual([]);
    setPubkey(A);
    expect([await found('pantry'), await found('grocery-a')]).toEqual([undefined, undefined]);
    // Nor for the next account.
    setPubkey(B);
    await say({ ask: 'pantry', pubkey: A });
    expect(heard).toEqual([]);
  });
});

it('tells the other tabs what it saved, and answers when they ask for it', async () => {
  const mine = save('pantry');
  tellTabs(new NDKEvent(ndk, mine));
  await wait(30);
  expect(heard).toMatchObject([{ save: { id: mine.id, sig: mine.sig } }]);
  await say({ ask: 'grocery-a', pubkey: A });
  await say({ ask: 'pantry', pubkey: B });
  expect(heard).toHaveLength(1);
  await say({ ask: 'pantry', pubkey: A });
  expect(heard).toMatchObject([{ save: { id: mine.id } }, { save: { id: mine.id } }]);
});

describe('a deletion from another tab', () => {
  const removal = (at: number, dTags: string[], owner = A, secret = alice): Event =>
    finalizeEvent(
      {
        kind: 5,
        created_at: at,
        tags: dTags.map((d) => ['a', `30078:${owner}:${d}`]),
        content: ''
      },
      secret
    );
  /** Relays compare ids when two events have the same date. A deletion goes first anyway. */
  function removalWithHigherId(than: Event, dTags: string[]): Event {
    for (let i = 0; ; i++) {
      const event = removal(than.created_at, [...dTags, `other-${i}`]);
      if (event.id > than.id) return event;
    }
  }
  const deletedAt = async (dTag: string) =>
    (await readBeforeSave(ndk, A, 30078, dTag)).read.deletedAt.get(dTag);

  it('replaces the saves up to its date, for everything it names', async () => {
    const [a, b] = [save('grocery-a'), save('grocery-b')];
    const later = save('grocery-c');
    for (const event of [a, b, later]) await say({ save: event });
    await say({ save: removalWithHigherId(b, ['grocery-a', 'grocery-b', 'grocery-c']) });
    for (const dTag of ['grocery-a', 'grocery-b']) {
      expect([await found(dTag), await deletedAt(dTag)]).toEqual([undefined, b.created_at]);
    }
    expect([await found('grocery-c'), await deletedAt('grocery-c')]).toEqual([later.id, undefined]);
    // From a tab that hadn't heard of it.
    await say({ save: a });
    expect(await found('grocery-a')).toBeUndefined();
    const again = save('grocery-a');
    await say({ save: again });
    expect(await found('grocery-a')).toBe(again.id);
  });

  it('counts next to an older one from relays, and not over a newer one', async () => {
    await say({ save: removal(100, ['grocery-a']) });
    const relays = (at: number) => ({ ...NONE, deletedAt: new Map([['grocery-a', at]]) });
    vi.mocked(readOwnRecords).mockResolvedValue(relays(50));
    expect(await deletedAt('grocery-a')).toBe(100);
    vi.mocked(readOwnRecords).mockResolvedValue(relays(150));
    expect(await deletedAt('grocery-a')).toBe(150);
  });

  it('is ignored from another account, about another account’s or kind of record, or with a bad signature', async () => {
    const real = removal(++ahead, ['grocery-a']);
    await say({ save: removal(ahead, ['grocery-a'], A, bob) });
    await say({ save: removal(ahead, ['grocery-a'], B) });
    await say({ save: { ...real, created_at: ahead + 1 } });
    const article = {
      kind: 5,
      created_at: ahead,
      tags: [['a', `30023:${A}:grocery-a`]],
      content: ''
    };
    await say({ save: finalizeEvent(article, alice) });
    expect(await deletedAt('grocery-a')).toBeUndefined();
  });

  it('is told, and passed on to a tab that asks', async () => {
    const event = removal(++ahead, ['grocery-a', 'grocery-b']);
    tellTabs(new NDKEvent(ndk, event));
    await say({ ask: 'grocery-b', pubkey: A });
    expect(heard).toMatchObject([{ save: { id: event.id } }, { save: { id: event.id } }]);
  });
});

describe('a turn', () => {
  it('asks the others, and waits half a second for what they say', async () => {
    const theirs = save('pantry');
    other.onmessage = ({ data }: MessageEvent) => {
      if (data.ask) setTimeout(() => other.postMessage({ save: theirs }), 300);
    };
    const began = Date.now();
    const id = await inTurn(A, 'pantry', async (asked) => {
      return (await readBeforeSave(ndk, A, 30078, 'pantry', { asked })).event?.id;
    });
    expect(id).toBe(theirs.id);
    expect(Date.now() - began).toBeLessThan(700);
  });

  it('is only for the same thing of the same account', async () => {
    const stuck = () => new Promise<never>(() => {});
    void inTurn(A, 'grocery-a', stuck);
    expect(await inTurn(A, 'grocery-b', async () => 'b')).toBe('b');
    expect(await inTurn(B, 'grocery-a', async () => 'bob')).toBe('bob');
    const waiting = inTurn(A, 'grocery-a', async () => 'late');
    expect(await Promise.race([waiting, wait(100)])).toBeUndefined();
    storage.stopSaving();
    expect(await waiting).toBe('late');
  });

  it('waited for longer than 30 seconds: goes on without it, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    void inTurn(A, 'pantry', () => new Promise(() => {}));
    const work = vi.fn(async () => 'saved');
    const saved = inTurn(A, 'pantry', work);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(await saved).toBe('saved');
    storage.stopSaving();
    await vi.advanceTimersByTimeAsync(100);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('that takes long is not cut off, and what goes wrong in it is not tried twice', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const work = vi.fn(() => new Promise((_, no) => setTimeout(() => no(new Error('no')), 40_000)));
    const failed = expect(inTurn(A, 'pantry', work)).rejects.toThrow('no');
    await vi.advanceTimersByTimeAsync(40_000);
    await failed;
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('is over well within 30 seconds when a relay never finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.mocked(readOwnRecords).mockReturnValue(new Promise(() => {}));
    const began = Date.now();
    let took = 0;
    const checked = inTurn(A, 'pantry', async (asked) => {
      const { read } = await readBeforeSave(ndk, A, 30078, 'pantry', { asked });
      took = Date.now() - began;
      return read.enough;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await checked).toBe(false);
    // Sending takes NDK 2.5 seconds at most.
    expect(took + 2500).toBeLessThan(20_000);
  });
});
