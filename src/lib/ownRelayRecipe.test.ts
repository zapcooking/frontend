import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import type { CollectResult, Filter, NostrEvent } from './relayCollect';
import { standardRelays } from './consts';
import {
  DELETION_TIMEOUT_MS,
  HEAD_START_MS,
  OWN_COPY_TIMEOUT_MS,
  OWN_RELAY,
  ownRelayAddressOf,
  withOwnRelayCopy
} from './ownRelayRecipe';

const cook = generateSecretKey();
const pubkey = getPublicKey(cook);
const someone = generateSecretKey();
const address = { kind: 30023, pubkey, identifier: 'plum-cake' };
const coordinate = `30023:${pubkey}:plum-cake`;
const AUTHORS_RELAY = 'wss://relay.cooksrelay.com';
const LISTS = 'wss://purplepag.es';

const sign = (kind: number, at: number, tags: string[][], content = '', key = cook) =>
  // Through JSON, as relays send it: nostr-tools marks what it signs as already checked.
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: at, tags, content }, key))
  ) as NostrEvent;
const recipe = (at: number, content = `version ${at}`, tags: string[][] = []) =>
  sign(30023, at, [['d', 'plum-cake'], ['title', 'Plum Cake'], ...tags], content);
const deleted = (at: number) => recipe(at, '', [['deleted', 'true']]);

type Relay = NostrEvent[] | 'down' | 'silent' | 'refuses';
let relays: Record<string, Relay>;
let asked: string[];

const matches = (e: NostrEvent, f: Filter) =>
  Object.entries(f).every(([k, v]) => {
    if (k === 'limit') return true;
    const want = v as (string | number)[];
    if (k === 'kinds') return want.includes(e.kind);
    if (k === 'authors') return want.includes(e.pubkey);
    if (k === 'ids') return want.includes(e.id);
    return e.tags.some((t) => `#${t[0]}` === k && want.includes(t[1]));
  });

/** `collect`, answered by `relays`. */
const ask = async (
  url: string,
  subs: Record<string, Filter>,
  { timeoutMs }: { timeoutMs: number }
) => {
  asked.push(url);
  const result: CollectResult = { events: {}, done: {}, closed: {} };
  const relay = relays[url.replace(/\/$/, '')] ?? [];
  for (const key of Object.keys(subs)) {
    result.events[key] = Array.isArray(relay) ? relay.filter((e) => matches(e, subs[key])) : [];
    result.done[key] = Array.isArray(relay) || relay === 'refuses';
    if (relay === 'refuses') result.closed[key] = 'restricted: members only';
  }
  if (relay === 'silent') await new Promise((resolve) => setTimeout(resolve, timeoutMs));
  return result;
};

const onNewer = vi.fn();
const open = (publicCopy: Promise<NostrEvent | null>, more: object = {}) =>
  withOwnRelayCopy(publicCopy, address, { wrap: (e) => e, onNewer, ask, ...more });
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
/** How long `work` takes on the fake clock, and what it gives. */
async function timed<T>(work: Promise<T>) {
  const start = Date.now();
  let took = -1;
  const done = work.finally(() => (took = Date.now() - start));
  done.catch(() => {});
  await vi.advanceTimersByTimeAsync(20000);
  return { value: await done, took };
}

beforeEach(() => {
  vi.useFakeTimers();
  relays = {};
  asked = [];
  onNewer.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('a recipe only our relay has', () => {
  it('opens', async () => {
    const ours = recipe(100);
    relays[OWN_RELAY] = [ours];
    expect((await timed(open(Promise.resolve(null)))).value).toEqual(ours);
  });

  it('opens when the public fetch fails', async () => {
    const ours = recipe(100);
    relays[OWN_RELAY] = [ours];
    const { value } = await timed(open(Promise.reject(new Error('timeout'))));
    expect(value).toEqual(ours);
  });

  it("doesn't wait out a public relay that never answers", async () => {
    const ours = recipe(100);
    relays = { [OWN_RELAY]: [ours], [standardRelays[0]]: 'silent' };
    const { value, took } = await timed(open(after(10000, null)));
    expect(value).toEqual(ours);
    expect(took).toBe(HEAD_START_MS + DELETION_TIMEOUT_MS);
  });

  it('shows a newer public one that turns up after ours', async () => {
    relays[OWN_RELAY] = [recipe(100)];
    const late = recipe(200);
    await timed(open(after(5000, late)));
    expect(onNewer.mock.calls).toEqual([[late]]);
  });

  it("doesn't go back to an older public one that turns up after ours", async () => {
    const ours = recipe(200);
    relays[OWN_RELAY] = [ours];
    expect((await timed(open(after(5000, recipe(100))))).value).toEqual(ours);
    expect(onNewer).not.toHaveBeenCalled();
  });

  it('is not found when nobody has it, and a failure stays a failure', async () => {
    expect((await timed(open(Promise.resolve(null)))).value).toBeNull();
    await expect(timed(open(Promise.reject(new Error('timeout'))))).rejects.toThrow('timeout');
  });

  it('ignores a copy that is forged, or is some other recipe', async () => {
    const forged = { ...recipe(100), content: 'changed' };
    const other = sign(30023, 100, [['d', 'other']], 'other');
    const stranger = sign(30023, 100, [['d', 'plum-cake']], 'not theirs', someone);
    for (const copy of [forged, other, stranger]) {
      // A relay that answers with whatever it likes.
      const lying = async (url: string, subs: Record<string, Filter>, o: { timeoutMs: number }) => {
        const r = await ask(url, subs, o);
        if (url === OWN_RELAY && r.events.versions) r.events.versions = [copy];
        return r;
      };
      expect((await timed(open(Promise.resolve(null), { ask: lying }))).value).toBeNull();
    }
  });
});

describe('different versions', () => {
  it('shows the public one at once, then ours when it is newer', async () => {
    const ours = recipe(200);
    relays[OWN_RELAY] = [ours];
    const theirs = recipe(100);
    expect(await open(Promise.resolve(theirs))).toEqual(theirs);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onNewer.mock.calls).toEqual([[ours]]);
  });

  it('keeps the public one when ours is older or the same', async () => {
    for (const ours of [recipe(100), recipe(200)]) {
      relays[OWN_RELAY] = [ours];
      expect((await timed(open(Promise.resolve(recipe(200))))).value?.created_at).toBe(200);
    }
    expect(onNewer).not.toHaveBeenCalled();
  });

  it('shows a newer one found on a public relay while checking ours', async () => {
    const newest = recipe(300);
    relays = { [OWN_RELAY]: [recipe(200)], [standardRelays[1]]: [newest] };
    expect((await timed(open(Promise.resolve(null)))).value).toEqual(newest);
  });

  it("without onNewer, uses ours only if it's already here", async () => {
    const ours = recipe(200);
    relays[OWN_RELAY] = [ours];
    const { value } = await timed(open(after(50, recipe(100)), { onNewer: undefined }));
    expect(value).toEqual(ours);

    const slow = async (...args: Parameters<typeof ask>) => {
      if (args[0] === OWN_RELAY) await after(500, null);
      return ask(...args);
    };
    const { value: first, took } = await timed(
      open(after(50, recipe(100)), { onNewer: undefined, ask: slow })
    );
    expect(first?.created_at).toBe(100);
    expect(took).toBe(50);
  });
});

describe('our relay slow or down', () => {
  for (const state of ['down', 'silent', 'refuses'] as const) {
    it(`${state}: a public recipe opens as fast`, async () => {
      relays[OWN_RELAY] = state;
      const { value, took } = await timed(open(after(300, recipe(100))));
      expect(value?.created_at).toBe(100);
      expect(took).toBe(300);
    });
  }

  it('a recipe nobody has is given up on after our own time limit', async () => {
    relays[OWN_RELAY] = 'silent';
    expect(await timed(open(Promise.resolve(null)))).toEqual({
      value: null,
      took: OWN_COPY_TIMEOUT_MS
    });
  });

  it('asks our relay once, and the others only if ours has something to use', async () => {
    relays[OWN_RELAY] = [recipe(100)];
    await timed(open(Promise.resolve(recipe(100))));
    expect(asked).toEqual([OWN_RELAY]);
  });
});

describe('a recipe its author deleted stays deleted', () => {
  const request = (tags: string[][], at = 150, key = cook) => sign(5, at, tags, '', key);
  const ours = recipe(100);
  beforeEach(() => void (relays[OWN_RELAY] = [ours]));
  const outcome = async () => (await timed(open(Promise.resolve(null)))).value;

  it('by a request for its address, on any public relay', async () => {
    for (const url of standardRelays) {
      relays = { [OWN_RELAY]: [ours], [url]: [request([['a', coordinate]])] };
      expect(await outcome()).toBeNull();
    }
  });

  it('by a request for its event', async () => {
    relays[standardRelays[0]] = [request([['e', ours.id]], 50)];
    expect(await outcome()).toBeNull();
  });

  it('by a request only our relay has', async () => {
    relays[OWN_RELAY] = [ours, request([['a', coordinate]])];
    expect(await outcome()).toBeNull();
  });

  it("by a request only the author's own relay has", async () => {
    relays[LISTS] = [
      sign(10002, 10, [
        ['r', 'wss://read.cooksrelay.com', 'read'],
        ['r', 'ws://127.0.0.1'],
        ['r', AUTHORS_RELAY, 'write']
      ])
    ];
    relays[AUTHORS_RELAY] = [request([['a', coordinate]])];
    expect(await outcome()).toBeNull();
    expect(asked).not.toContain('wss://read.cooksrelay.com');
    expect(asked).not.toContain('ws://127.0.0.1');
  });

  it('by a request on a relay the reader added', async () => {
    relays['wss://relay.myrelay.com'] = [request([['a', coordinate]])];
    const { value } = await timed(
      open(Promise.resolve(null), { relays: ['wss://relay.myrelay.com/', OWN_RELAY] })
    );
    expect(value).toBeNull();
  });

  it('by a "deleted" replacement, which is what the page shows', async () => {
    const gone = deleted(200);
    relays[standardRelays[2]] = [gone, request([['a', coordinate]], 201)];
    expect(await outcome()).toEqual(gone);
  });

  it('by a "deleted" replacement on our relay, over an older public copy', async () => {
    const gone = deleted(200);
    relays[OWN_RELAY] = [gone, request([['a', coordinate]], 201)];
    await timed(open(Promise.resolve(recipe(100))));
    expect(onNewer.mock.calls).toEqual([[gone]]);
  });

  it('by a "deleted" replacement on our relay, even when no public relay answers', async () => {
    const gone = deleted(200);
    relays[OWN_RELAY] = [gone];
    for (const url of standardRelays) relays[url] = 'down';
    expect(await outcome()).toEqual(gone);
  });

  it('and is never shown as a newer version', async () => {
    relays[OWN_RELAY] = [recipe(200)];
    relays[standardRelays[0]] = [request([['a', coordinate]], 250)];
    expect((await timed(open(Promise.resolve(recipe(100))))).value?.created_at).toBe(100);
    expect(onNewer).not.toHaveBeenCalled();
  });

  it("when no public relay can say, ours isn't used", async () => {
    for (const state of ['down', 'silent', 'refuses'] as const) {
      relays = { [OWN_RELAY]: [ours] };
      for (const url of standardRelays) relays[url] = state;
      expect(await outcome()).toBeNull();
      // Our own relay doesn't count as one, even if the reader added it.
      const { value } = await timed(open(Promise.resolve(null), { relays: [OWN_RELAY] }));
      expect(value).toBeNull();
    }
    relays[standardRelays[3]] = [];
    expect(await outcome()).toEqual(ours);
  });

  it('but published again later, it opens', async () => {
    const again = recipe(300);
    relays[OWN_RELAY] = [again];
    relays[standardRelays[0]] = [request([['a', coordinate]], 250)];
    expect(await outcome()).toEqual(again);
  });

  it("and nobody else's request counts, nor a forged one", async () => {
    relays[standardRelays[0]] = [request([['a', coordinate]], 150, someone)];
    relays[standardRelays[1]] = [
      { ...request([['a', `${coordinate}x`]]), tags: [['a', coordinate]] }
    ];
    expect(await outcome()).toEqual(ours);
  });
});

describe('a recipe we block', () => {
  it('stays hidden, as the only copy or as a newer one', async () => {
    relays[OWN_RELAY] = [recipe(200)];
    const allow = vi.fn(async () => false);
    expect((await timed(open(Promise.resolve(null), { allow }))).value).toBeNull();
    await timed(open(Promise.resolve(recipe(100)), { allow }));
    expect(allow).toHaveBeenCalledTimes(2);
    expect(onNewer).not.toHaveBeenCalled();
  });

  it('stays hidden when the block list fails to load', async () => {
    relays[OWN_RELAY] = [recipe(200)];
    const allow = () => Promise.reject(new Error('offline'));
    expect((await timed(open(Promise.resolve(null), { allow }))).value).toBeNull();
  });
});

describe('a link by event id', () => {
  it('finds the address on our relay', async () => {
    const ours = recipe(100);
    relays[OWN_RELAY] = [ours];
    const links = [ours.id, nip19.noteEncode(ours.id), nip19.neventEncode({ id: ours.id })];
    for (const link of links) {
      expect(await ownRelayAddressOf(link, [30023], ask)).toEqual(address);
    }
  });

  it('ignores an event that was not asked for', async () => {
    const event = recipe(100);
    const lying = async (): Promise<CollectResult> => ({
      events: { byId: [event] },
      done: { byId: true },
      closed: {}
    });
    expect(await ownRelayAddressOf('f'.repeat(64), [30023], lying)).toBeNull();
    expect(await ownRelayAddressOf(event.id, [35000], lying)).toBeNull();
  });

  it('finds nothing for another kind, another id or a bad link', async () => {
    const note = sign(1, 100, [['d', 'x']]);
    relays[OWN_RELAY] = [note];
    for (const link of [note.id, 'f'.repeat(64), 'nonsense', nip19.npubEncode(pubkey)]) {
      expect(await ownRelayAddressOf(link, [30023], ask)).toBeNull();
    }
  });
});
