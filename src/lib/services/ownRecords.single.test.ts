import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const [A, B, C] = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.net'];
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [A, B, C] }));
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => ({
  ...(await original()),
  NDKRelaySet: class {
    constructor(public relays: Set<{ url: string }>) {}
    static fromRelayUrls = (urls: string[]) => ({
      relays: new Set(urls.map((url) => ({ url, status: 5 })))
    });
  }
}));
const { readOwnRecords } = await import('./ownRecords');

const ME = 'a'.repeat(64);
const KIND = 30078;
const week = (id: string, created_at: number, d = 'w1') => ({
  id,
  pubkey: ME,
  kind: KIND,
  created_at,
  tags: [['d', d]]
});
const deletion = (created_at: number, d = 'w1') => ({
  id: `gone${created_at}`,
  pubkey: ME,
  kind: 5,
  created_at,
  tags: [['a', `${KIND}:${ME}:${d}`]]
});
type Stored = ReturnType<typeof week>;
interface Filter {
  kinds: number[];
  until?: number;
  limit: number;
  '#d'?: string[];
}

interface Relay {
  holds?: Stored[];
  /** How an answer ends. Default: it says it has sent everything. */
  ends?: 'closed' | 'never';
  /** Most it sends for one filter. */
  cap?: number;
  /** Before each answer. */
  delay?: number;
}

async function read(
  relays: Record<string, Relay>,
  options: Parameters<typeof readOwnRecords>[3],
  wait = 12_000
) {
  const asked: Record<string, number> = { [A]: 0, [B]: 0, [C]: 0 };
  const ndk = {
    subscribe: (filters: Filter[], _: unknown, set: { relays: Set<{ url: string }> }) => {
      const [relay] = set.relays;
      const { holds = [], ends, cap = 500, delay = 0 } = relays[relay.url] ?? {};
      const sub = Object.assign(new EventEmitter(), {
        stop: () => void sub.removeAllListeners(),
        start() {
          asked[relay.url]++;
          setTimeout(() => {
            for (const f of filters) {
              holds
                .filter((e) => f.kinds.includes(e.kind) && e.created_at <= (f.until ?? Infinity))
                .filter((e) => !f['#d'] || f['#d'].includes(e.tags[0][1]))
                .sort((x, y) => y.created_at - x.created_at)
                .slice(0, Math.min(cap, f.limit))
                .forEach((e) => sub.emit('event', e, relay));
            }
            if (ends === 'closed') sub.emit('closed');
            else if (!ends) sub.emit('eose');
          }, delay);
        }
      });
      return sub;
    }
  };
  const started = Date.now();
  let took = 0;
  const reading = readOwnRecords(ndk as never, ME, KIND, options).then((r) => {
    took = Date.now() - started;
    return r;
  });
  await vi.advanceTimersByTimeAsync(wait);
  return { result: await reading, asked, took };
}

const ids = (r: { events: { id: string }[] }) => r.events.map((e) => e.id).sort();
const ONE = { dTags: ['w1'], everyRelay: true, deletions: true };
const everyone = (relay: Relay) => ({ [A]: relay, [B]: relay, [C]: relay });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('one record', () => {
  it('asks each relay once, and waits for the slowest', async () => {
    const holds = [week('x', 100)];
    const { result, asked, took } = await read(
      { [A]: { holds, delay: 3000 }, [B]: { holds }, [C]: { holds } },
      ONE
    );
    expect(result).toMatchObject({ complete: true, enough: true, silent: [] });
    expect(asked).toEqual({ [A]: 1, [B]: 1, [C]: 1 });
    expect(took).toBe(3000);
  });

  it('uses a newer version that only the slowest relay has', async () => {
    const old = { holds: [week('old', 100)] };
    const { result } = await read(
      { [A]: { holds: [week('new', 200)], delay: 5000 }, [B]: old, [C]: old },
      ONE
    );
    expect(ids(result)).toEqual(['new']);
  });

  it('uses the newest of several versions from one relay, even one that sends few at a time', async () => {
    const versions = [week('v1', 100), week('v3', 300), week('v2', 200)];
    for (const cap of [500, 2, 1]) {
      const { result } = await read(everyone({ holds: versions, cap }), ONE);
      expect(ids(result)).toEqual(['v3']);
    }
  });

  it('finds the newest deletion, with or without the record', async () => {
    const gone = [deletion(150), deletion(250)];
    for (const holds of [gone, [...gone, week('x', 100)]]) {
      const { result, asked } = await read(everyone({ holds }), ONE);
      expect(result.deletedAt.get('w1')).toBe(250);
      expect(asked[A]).toBe(1);
    }
  });

  it('an answer that is cut off does not count as finished, whatever it sent', async () => {
    const cut: Relay = { holds: [week('x', 100)], ends: 'closed' };
    const { result } = await read(everyone(cut), ONE);
    expect(result).toMatchObject({ complete: false, enough: false });
    expect(ids(result)).toEqual(['x']);
  });

  it('nor does one that stops partway, and that relay is named', async () => {
    const holds = [week('x', 100)];
    const { result } = await read(
      { [A]: { holds, ends: 'never' }, [B]: { holds }, [C]: { holds } },
      ONE
    );
    expect(result).toMatchObject({ complete: false, enough: true, silent: [A] });
  });

  it('nor does a refusal', async () => {
    const { result } = await read(everyone({ ends: 'closed' }), ONE);
    expect(result).toMatchObject({ complete: false, enough: false, events: [] });
  });
});

describe('more than one record is still read page by page', () => {
  const holds = ['w1', 'w2', 'w3'].map((d, i) => week(d, 100 + i, d));
  for (const dTags of [undefined, ['w1', 'w2', 'w3']]) {
    it(dTags ? 'several named records' : 'every record', async () => {
      const { result, asked } = await read(everyone({ holds, cap: 1 }), { dTags });
      expect(ids(result)).toEqual(['w1', 'w2', 'w3']);
      expect(asked[A]).toBeGreaterThan(3);
    });
  }
});
