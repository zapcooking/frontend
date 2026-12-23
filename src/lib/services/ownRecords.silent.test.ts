import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const URLS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://quiet.example'];
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => URLS }));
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
const record = { id: 'x', pubkey: ME, created_at: 100, tags: [['d', 'pantry']] };

/** Each relay sends the record, then says it's done, unless it's one of `quiet`. */
async function read(quiet: string[], everyRelay: boolean) {
  const ndk = {
    subscribe: (
      [filter]: Array<{ until?: number }>,
      _: unknown,
      set: { relays: Set<{ url: string }> }
    ) => {
      const [relay] = set.relays;
      const sub = Object.assign(new EventEmitter(), {
        stop() {},
        start() {
          if (quiet.includes(relay.url)) return;
          if (filter.until === undefined) sub.emit('event', record, relay);
          sub.emit('eose');
        }
      });
      return sub;
    }
  };
  let early: string | Awaited<ReturnType<typeof readOwnRecords>> = 'waiting';
  const reading = readOwnRecords(ndk as never, ME, 30078, { everyRelay });
  void reading.then((r) => (early = r));
  await vi.advanceTimersByTimeAsync(9000);
  const atNine = early;
  await vi.advanceTimersByTimeAsync(3000);
  return { early: atNine, result: await reading };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('before a save: waits for a silent relay, then names it', async () => {
  const { early, result } = await read([URLS[2]], true);
  expect(early).toBe('waiting');
  expect(result).toMatchObject({ complete: false, enough: true, silent: [URLS[2]] });
  expect(result.events).toHaveLength(1);
});

it('too few answered is not enough, whoever was silent', async () => {
  const { result } = await read(URLS, true);
  expect(result).toMatchObject({ complete: false, enough: false, events: [] });
  expect(result.silent).toEqual(URLS);
});

it('a load does not wait for it', async () => {
  const { early } = await read([URLS[2]], false);
  expect(early).toMatchObject({ complete: true, enough: true });
});
