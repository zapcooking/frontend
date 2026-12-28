import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';

const mocks = vi.hoisted(() => ({
  freshNote: vi.fn(),
  freshClose: vi.fn(),
  viaRepost: vi.fn(),
  outbox: vi.fn(),
  goto: vi.fn(async () => {})
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: mocks.outbox }));
vi.mock('$lib/freshFeed/relay', () => ({
  FreshClient: class {
    note = mocks.freshNote;
    close = mocks.freshClose;
  }
}));
vi.mock('$lib/repostEmbed', () => ({
  fetchEventViaRepostEmbed: mocks.viaRepost,
  repostLookupRelayUrls: (pool: string[]) => [...pool, 'wss://wide.example']
}));
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => ({
  ...(await original()),
  NDKRelaySet: { fromRelayUrls: (urls: string[]) => ({ urls }) }
}));

import { findNote, GIVE_UP_MS, WIDEN_AFTER_MS } from './noteLookup';
import { eventPath } from './utils/eventUrl';
import { openNote, rememberNote, rememberedNote } from './shownNotes';

const ID = 'a'.repeat(64);
const AUTHOR = 'b'.repeat(64);
const raw = (id = ID) => ({
  id,
  pubkey: AUTHOR,
  kind: 1,
  created_at: 1,
  tags: [],
  content: 'Soup',
  sig: 'c'.repeat(128)
});
const note = (id = ID) => new NDKEvent(undefined, raw(id));

class Sub {
  relayFilters = new Map<string, unknown>();
  eosesSeen = new Set<string>();
  stopped = false;
  closeOnEose = false;
  private heard: ((e: NDKEvent) => void)[] = [];
  constructor(public urls: string[]) {
    for (const url of urls) this.relayFilters.set(url, []);
  }
  on(name: string, fn: (e: NDKEvent) => void) {
    if (name === 'event') this.heard.push(fn);
  }
  stop() {
    this.stopped = true;
  }
  send(e: NDKEvent) {
    if (!this.stopped) for (const fn of this.heard) fn(e);
  }
  answerAll() {
    for (const url of this.urls) this.eosesSeen.add(url);
  }
}

let subs: Sub[];
let found: ReturnType<typeof vi.fn>;
let missing: ReturnType<typeof vi.fn>;
const POOL = ['wss://one.example', 'wss://two.example'];
const ndk = {
  pool: { relays: new Map(POOL.map((u) => [u, {}])) },
  subscribe: (_f: unknown, _o: unknown, set?: { urls: string[] }) => {
    const sub = new Sub(set?.urls ?? POOL);
    subs.push(sub);
    return sub;
  }
} as unknown as NDK;
const start = (ref = {}) => findNote(ndk, { id: ID, ...ref }, { found, missing } as never);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  subs = [];
  found = vi.fn();
  missing = vi.fn();
  mocks.freshNote.mockResolvedValue(null);
  mocks.viaRepost.mockResolvedValue(null);
  mocks.outbox.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe('findNote', () => {
  it('uses the post the reader just opened, without asking a relay', async () => {
    const id = 'd'.repeat(64);
    const event = note(id);
    await openNote(event);
    expect(mocks.goto.mock.calls).toEqual([[eventPath(event)]]);
    findNote(ndk, { id }, { found, missing } as never);
    expect(found).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(found).toHaveBeenCalledWith(event);
    expect(subs).toHaveLength(0);
  });

  it('drops a remembered post when the reader has already moved on', async () => {
    const id = 'f'.repeat(64);
    rememberNote(note(id));
    findNote(ndk, { id }, { found, missing } as never)();
    await Promise.resolve();
    expect(found).not.toHaveBeenCalled();
  });

  it("asks the app's relays and the link's hints together", () => {
    start({ hints: ['wss://hint.example'] });
    expect(subs[0].urls).toEqual([...POOL, 'wss://hint.example']);
    subs[0].send(note());
    expect(found).toHaveBeenCalledOnce();
    expect(subs[0].stopped).toBe(true);
    expect(subs[0].closeOnEose).toBe(true);
  });

  it("finds a post only the Fresh feed's relay has", async () => {
    mocks.freshNote.mockResolvedValue(raw());
    start();
    subs[0].answerAll();
    await vi.advanceTimersByTimeAsync(300);
    expect(found.mock.calls[0][0].content).toBe('Soup');
    expect(missing).not.toHaveBeenCalled();
    expect(mocks.freshClose).toHaveBeenCalled();
  });

  it("asks the author's own relays when the link names the author", async () => {
    mocks.outbox.mockResolvedValue(['wss://author.example', 'http://bad.example']);
    start({ author: AUTHOR });
    await vi.advanceTimersByTimeAsync(WIDEN_AFTER_MS);
    expect(subs.at(-1)!.urls).toEqual(['wss://author.example']);
    subs.at(-1)!.send(note());
    expect(found).toHaveBeenCalledOnce();
  });

  it('waits for a slow relay after the others say no', async () => {
    start();
    subs[0].eosesSeen.add(POOL[0]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(missing).not.toHaveBeenCalled();
    subs[0].send(note());
    expect(found).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    expect(missing).not.toHaveBeenCalled();
  });

  it('says it is missing once every relay has answered', async () => {
    start();
    subs[0].answerAll();
    await vi.advanceTimersByTimeAsync(300);
    subs[1].answerAll();
    await vi.advanceTimersByTimeAsync(300);
    expect(missing.mock.calls).toEqual([[true]]);
  });

  it('gives up on silent relays, but still takes a late answer', async () => {
    start();
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    expect(missing.mock.calls).toEqual([[false]]);
    subs[0].send(note());
    expect(found).toHaveBeenCalledOnce();
  });

  it('ignores answers after it is stopped, and posts with another id', async () => {
    const stop = start();
    subs[0].send(note('e'.repeat(64)));
    let answer: (e: unknown) => void = () => {};
    mocks.freshNote.mockReturnValue(new Promise((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(WIDEN_AFTER_MS);
    stop();
    answer(raw());
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    expect(found).not.toHaveBeenCalled();
    expect(missing).not.toHaveBeenCalled();
    expect(subs.every((s) => s.stopped)).toBe(true);
  });
});

it('keeps only the latest posts', () => {
  const id = (n: number) => n.toString(16).padStart(64, '0');
  for (let n = 1; n <= 101; n++) rememberNote(note(id(n)));
  expect(rememberedNote(id(1))).toBeNull();
  expect(rememberedNote(id(101))?.id).toBe(id(101));
});
