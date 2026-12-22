import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const outbox: string[] = [];
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => outbox }));

interface FakeRelay {
  url: string;
  status: number;
}
const relays = new Map<string, FakeRelay>();
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => ({
  ...(await original()),
  NDKRelaySet: {
    fromRelayUrls: (urls: string[]) => ({ relays: new Set(urls.map((u) => relays.get(u)!)) })
  }
}));

const { readCurrent, verdict } = await import('./relayRecheck');

class Sub extends EventEmitter {
  eosesSeen = new Set<FakeRelay>();
  stopped = false;
  start() {}
  stop() {
    this.stopped = true;
  }
}

const ME = 'a'.repeat(64);
const event = (createdAt: number, id = 'x', pubkey = ME) => ({
  id,
  pubkey,
  created_at: createdAt,
  tags: [['d', 'mealplan-1']]
});

let sub: Sub;
function read() {
  sub = new Sub();
  const ndk = {
    explicitRelayUrls: ['wss://a', 'wss://b'],
    pool: { relays: new Map([['wss://pool', relays.get('wss://pool')!]]) },
    subscribe: () => sub
  };
  return readCurrent(ndk as any, ME, { kinds: [30078], '#d': ['mealplan-1'] });
}
const answer = (url: string) => sub.eosesSeen.add(relays.get(url)!);
async function outcome(promise: Promise<any>, ms: number) {
  let result: any = 'waiting';
  void promise.then((r) => (result = r));
  await vi.advanceTimersByTimeAsync(ms);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  outbox.splice(0, outbox.length, 'wss://a', 'wss://b');
  relays.clear();
  for (const url of ['wss://a', 'wss://b', 'wss://pool']) relays.set(url, { url, status: 5 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('when relay answers can be trusted', () => {
  it('needs every connected write relay, and at least half of all of them', () => {
    expect(verdict(['answered', 'answered'])).toBe('confirmed');
    expect(verdict(['answered', 'waiting'])).toBe('wait');
    expect(verdict(['answered', 'unreachable'])).toBe('confirmed');
    expect(verdict(['answered', 'unreachable', 'refused'])).toBe('unconfirmed');
    expect(verdict(['unreachable'])).toBe('unconfirmed');
    expect(verdict([])).toBe('unconfirmed');
  });

  it('leaves out an empty answer from a relay that refuses these records', () => {
    expect(verdict(['answered', 'empty', 'unreachable', 'unreachable'])).toBe('unconfirmed');
    expect(verdict(['answered', 'answered', 'empty', 'unreachable'])).toBe('confirmed');
    expect(verdict(['answered', 'empty', 'empty'])).toBe('confirmed');
    expect(verdict(['answered', 'empty', 'waiting'])).toBe('wait');
    expect(verdict(['empty'])).toBe('unconfirmed');
  });

  it('waits for the slower write relay, and keeps its newer version', async () => {
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    sub.emit('event', event(100, 'old'), relays.get('wss://a'));
    answer('wss://a');
    answer('wss://pool');
    expect(await outcome(promise, 3000)).toBe('waiting');
    sub.emit('event', event(200, 'new'), relays.get('wss://b'));
    answer('wss://b');
    const result = await outcome(promise, 100);
    expect(result.status).toBe('confirmed');
    expect(result.events.get('mealplan-1').id).toBe('new');
    expect(sub.stopped).toBe(true);
  });

  it('a timeout is not an empty answer', async () => {
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    answer('wss://a');
    expect(await outcome(promise, 10100)).toEqual({ status: 'unconfirmed' });
  });

  it('no relay reachable is not an empty answer', async () => {
    for (const r of relays.values()) r.status = 1;
    const promise = read();
    expect(await outcome(promise, 4200)).toEqual({ status: 'unconfirmed' });
  });

  it('a relay that refuses the read hasn’t answered', async () => {
    outbox.splice(0, outbox.length, 'wss://a');
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    sub.emit('closed', relays.get('wss://a'), 'auth-required');
    expect(await outcome(promise, 100)).toEqual({ status: 'unconfirmed' });
  });

  it('offline: doesn’t ask', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(await outcome(read(), 0)).toEqual({ status: 'unconfirmed' });
  });

  it('doesn’t wait long for a relay that isn’t one of the cook’s', async () => {
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    answer('wss://a');
    answer('wss://b');
    expect((await outcome(promise, 1200)).status).toBe('confirmed');
  });

  it('ignores our own unconfirmed publish and other authors', async () => {
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    sub.emit('event', event(900, 'echo'), undefined);
    sub.emit('event', event(900, 'other', 'f'.repeat(64)), relays.get('wss://a'));
    sub.emit('event', event(100, 'mine'), relays.get('wss://a'));
    for (const url of relays.keys()) answer(url);
    const result = await outcome(promise, 100);
    expect(result.events.get('mealplan-1').id).toBe('mine');
  });

  it('keeps our own publish once a relay sends it back', async () => {
    const promise = read();
    await vi.advanceTimersByTimeAsync(0);
    sub.emit('event', event(900, 'echo'), undefined);
    sub.emit('event', event(100, 'old'), relays.get('wss://a'));
    sub.emit('event:dup', 'echo', relays.get('wss://b'));
    for (const url of relays.keys()) answer(url);
    const result = await outcome(promise, 100);
    expect(result.events.get('mealplan-1').id).toBe('echo');
  });

  describe('with nostr.wine among the write relays', () => {
    const WINE = 'wss://nostr.wine/';
    /** Two relays that can't be reached may hold a newer copy, saved on another device. */
    async function twoDown() {
      outbox.splice(0, outbox.length, 'wss://a', 'wss://b', 'wss://c', WINE);
      for (const url of outbox) relays.set(url, { url, status: 5 });
      for (const url of ['wss://b', 'wss://c']) relays.get(url)!.status = 1;
      const promise = read();
      await vi.advanceTimersByTimeAsync(0);
      sub.emit('event', event(100, 'old'), relays.get('wss://a'));
      for (const url of ['wss://a', 'wss://pool']) answer(url);
      return promise;
    }

    it('its empty answer and one real answer aren’t enough when two relays are down', async () => {
      const promise = twoDown();
      await vi.advanceTimersByTimeAsync(0);
      answer(WINE);
      expect(await outcome(promise, 10100)).toEqual({ status: 'unconfirmed' });
    });

    it('counts it when it has the record, as it can for its paying members', async () => {
      const promise = twoDown();
      await vi.advanceTimersByTimeAsync(0);
      sub.emit('event', event(200, 'paid'), relays.get(WINE));
      answer(WINE);
      const result = await outcome(promise, 10100);
      expect(result.status).toBe('confirmed');
      expect(result.events.get('mealplan-1').id).toBe('paid');
    });

    it('counts it when another relay sent the same record first', async () => {
      const promise = twoDown();
      await vi.advanceTimersByTimeAsync(0);
      // NDK reports a second relay's copy this way, without the event.
      sub.emit('event:dup', 'old', relays.get(WINE));
      answer(WINE);
      const result = await outcome(promise, 10100);
      expect(result.status).toBe('confirmed');
      expect(result.events.get('mealplan-1').id).toBe('old');
    });

    it('someone else’s record from it doesn’t count', async () => {
      const promise = twoDown();
      await vi.advanceTimersByTimeAsync(0);
      sub.emit('event', event(200, 'other', 'f'.repeat(64)), relays.get(WINE));
      sub.emit('event:dup', 'other', relays.get(WINE));
      answer(WINE);
      expect(await outcome(promise, 10100)).toEqual({ status: 'unconfirmed' });
    });
  });
});
