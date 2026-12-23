import { expect, it, vi } from 'vitest';
import { NDKEvent, NDKPrivateKeySigner, type NDKRelaySet } from '@nostr-dev-kit/ndk';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  matchFilter,
  type Filter
} from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { createRelayQuery, type RelayModule } from '$lib/savedList';
import { __setOwnListQueryForTests } from '$lib/ownListEdit';
import { APP, OWN, net, type Signed } from './ownListEdit.testnet';

/**
 * Fake relays for the own-list tests: the socket layer is fake, everything
 * above it is real. A test file that uses this mocks `$lib/nostr` and
 * `$lib/relayListCache` from ownListEdit.testnet.ts (see ownListEdit.test.ts).
 */

export { APP, OWN, net, type Signed };

export interface Member {
  key: Uint8Array;
  pubkey: string;
}
export const newMember = (): Member => {
  const key = generateSecretKey();
  return { key, pubkey: getPublicKey(key) };
};

export const signedList = (
  member: Member,
  kind: number,
  tags: string[][],
  o: { content?: string; created_at?: number } = {}
): Signed =>
  finalizeEvent(
    { kind, tags, content: o.content ?? '', created_at: o.created_at ?? 1000 },
    member.key
  );

/** An NDK stand-in that signs as `member`. */
export const ndkFor = (member: Member) =>
  ({
    signer: new NDKPrivateKeySigner(bytesToHex(member.key)),
    pool: { getRelay: (url: string) => ({ url }) },
    debug: { extend: () => () => {} },
    fetchEvents: async () => new Set(),
    fetchEvent: async () => null
  }) as never;

const relayModule = {
  Relay: {
    connect: async (url: string) => ({
      close() {},
      subscribe(filters: Filter[], on: { onevent(e: Signed): void; oneose(): void }) {
        const relay = net.relays[url] ?? { silent: true };
        net.asked.push({ url, filter: filters[0] });
        net.duringRead?.();
        if (relay.silent) return;
        const answer = () => {
          for (const e of relay.events ?? []) {
            if (relay.careless || matchFilter(filters[0], e)) on.onevent(e);
          }
          on.oneose();
        };
        if (relay.delay) setTimeout(answer, relay.delay);
        else answer();
      }
    })
  }
} as unknown as RelayModule;

export async function resetNet(): Promise<void> {
  net.relays = { [OWN]: {}, [APP[0]]: {}, [APP[1]]: {} };
  net.ownWrite = [OWN];
  net.asked = [];
  net.publish = 'ok';
  net.published = [];
  net.duringRead = null;
  // An edit loads these on first use. Loaded here, one by one: two edits that
  // load a mocked file at the same time can get the real one.
  await import('$lib/relayListCache');
  await import('$lib/nip65Routing');
  await import('$lib/followSafety');
  __setOwnListQueryForTests(createRelayQuery(async () => relayModule));
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (
    this: NDKEvent,
    set?: NDKRelaySet
  ) {
    const event = this.rawEvent() as Signed;
    const relays = [...(set?.relays ?? [])].map((r) => r.url);
    net.published.push({ event, relays });
    if (net.publish !== 'lost') {
      for (const url of relays) {
        const relay = net.relays[url];
        if (relay && !relay.silent) {
          relay.events = [...(relay.events ?? []).filter((e) => e.kind !== event.kind), event];
        }
      }
    }
    if (net.publish !== 'ok') throw new Error('no relay acknowledged it');
    return new Set() as never;
  });
}

const realImmediate = setImmediate;
/** Run fake time until `work` ends. Real turns in between let imports load. */
export async function settle<T>(work: Promise<T>): Promise<T> {
  let done = false;
  work.then(
    () => (done = true),
    () => (done = true)
  );
  while (!done) {
    await new Promise<void>((r) => realImmediate(r));
    await vi.advanceTimersByTimeAsync(50);
  }
  return work;
}

export interface ListUnderTest {
  kind: number;
  dTag?: string;
  /** The tag that entry `n` has in the list. */
  entry(n: number): string[];
  /** Tap: add entry `n`. A failure may throw or not. */
  add(n: number): Promise<unknown>;
  /** The screen reads the member's list `event`, as at page load. */
  load(event: Signed): Promise<unknown>;
  /** The values on screen. */
  shown(): string[];
  /** What the member was told, if anything. */
  told(): string;
  unconfirmed: string | RegExp;
  signIn(member: Member): void;
  /** The entries of a published list, private ones too. */
  entriesOf?(event: Signed): string[][];
  /** The screen keeps a failed tap (a mute still hides on this device). */
  keepsTap?: boolean;
  /** Content a list can have. */
  content?: string;
  /** Adding changes the content (a private entry). */
  addsToContent?: boolean;
}

/** Tests 1 to 7 of the brief, for one list, and one for a slow relay with a newer list. */
export function ownListTests(make: (member: Member) => ListUnderTest): void {
  const start = () => {
    const member = newMember();
    const list = make(member);
    list.signIn(member);
    const listed = (n: number, extra: string[][] = [], created_at = 1000) =>
      signedList(
        member,
        list.kind,
        [
          ...(list.dTag ? [['d', list.dTag]] : []),
          ...extra,
          ...Array.from({ length: n }, (_, i) => list.entry(i))
        ],
        { content: list.content, created_at }
      );
    const entriesOf = list.entriesOf ?? ((e: Signed) => e.tags);
    const attempt = (n: number) => settle(Promise.resolve(list.add(n)).catch(() => {}));
    const values = (e: Signed) => entriesOf(e).map((t) => t[1]);
    const nothingSaved = () => {
      expect(net.published).toHaveLength(0);
      if (!list.keepsTap) expect(list.shown()).not.toContain(list.entry(99)[1]);
      expect(list.told()).toMatch(list.unconfirmed);
    };
    return { member, list, listed, entriesOf, attempt, values, nothingSaved };
  };

  it('publishes nothing when one relay answers with nothing and the others are silent', async () => {
    const { attempt, nothingSaved } = start();
    net.relays = { [OWN]: {}, [APP[0]]: { silent: true }, [APP[1]]: { silent: true } };
    await attempt(99);
    nothingSaved();
  });

  it("publishes nothing when the member's own write relay is silent", async () => {
    const { attempt, nothingSaved } = start();
    net.relays[OWN] = { silent: true };
    await attempt(99);
    nothingSaved();
  });

  it('adds to a list that only a slower relay has, and keeps the rest of it', async () => {
    const { list, listed, attempt, values, entriesOf } = start();
    const base = listed(40, [
      ['title', 'Mine'],
      ['x-other-app', 'kept', 'as is']
    ]);
    net.relays[APP[1]] = { events: [base], delay: 2000 };
    await attempt(99);
    expect(net.published).toHaveLength(1);
    const { event, relays } = net.published[0];
    for (const t of base.tags) expect(event.tags).toContainEqual(t);
    expect(entriesOf(event).length).toBe(entriesOf(base).length + 1);
    expect(values(event)).toContain(list.entry(99)[1]);
    if (!list.addsToContent) expect(event.content).toBe(base.content);
    expect(event.created_at).toBeGreaterThan(base.created_at);
    expect([...relays].sort()).toEqual([OWN, ...APP].sort());
    expect(list.shown()).toContain(list.entry(0)[1]);
  });

  it('builds on the newest list, also when a slower relay has it', async () => {
    const { list, listed, attempt, values } = start();
    const slow = 'wss://own-two.example';
    net.ownWrite = [OWN, slow];
    net.relays[OWN] = { events: [listed(1)] };
    net.relays[slow] = { events: [listed(3, [], 2000)], delay: 3000 };
    await attempt(99);
    expect(net.published[0].relays).toContain(slow);
    for (const n of [0, 1, 2, 99]) {
      expect(values(net.published[0].event)).toContain(list.entry(n)[1]);
    }
  });

  it('creates the list when enough relays confirm there is none', async () => {
    const { list, attempt, values } = start();
    await attempt(99);
    expect(net.published).toHaveLength(1);
    expect(values(net.published[0].event).filter((v) => v === list.entry(99)[1])).toHaveLength(1);
    expect(list.shown()).toContain(list.entry(99)[1]);
  });

  it('builds on the list seen earlier when every relay now answers with nothing', async () => {
    const { list, listed, attempt, values } = start();
    await settle(Promise.resolve(list.load(listed(5))));
    await attempt(99);
    expect(net.published).toHaveLength(1);
    for (const n of [0, 1, 2, 3, 4, 99]) {
      expect(values(net.published[0].event)).toContain(list.entry(n)[1]);
    }
  });

  it('dates a second change in the same second later than the first', async () => {
    const { list, attempt, values } = start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    await attempt(98);
    // Nothing of the first is found again: only this session knows it.
    for (const url of Object.keys(net.relays)) net.relays[url] = {};
    await attempt(99);
    expect(net.published).toHaveLength(2);
    const [one, two] = net.published.map((p) => p.event);
    expect(two.created_at).toBeGreaterThan(one.created_at);
    for (const n of [98, 99]) expect(values(two)).toContain(list.entry(n)[1]);
  });

  it('publishes nothing when another account is signed in after the read', async () => {
    const { list, attempt } = start();
    net.duringRead = () => list.signIn(newMember());
    await attempt(99);
    expect(net.published).toHaveLength(0);
  });
}
