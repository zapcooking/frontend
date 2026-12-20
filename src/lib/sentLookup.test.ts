import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ relays: [] as any[] }));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: { fromRelayUrls: () => ({ relays: new Set(h.relays) }) },
  NDKSubscriptionCacheUsage: { ONLY_RELAY: 'only-relay' }
}));
import { findSent } from './sentLookup';

let sub: any;
let on: Record<string, (...args: any[]) => void>;
const ndk: any = { subscribe: vi.fn(() => sub) };
const relay = (url: string, status = 5) => ({ url, status });

beforeEach(() => {
  vi.useFakeTimers();
  on = {};
  sub = {
    eosesSeen: new Set(),
    on: (name: string, cb: () => void) => (on[name] = cb),
    start: vi.fn(),
    stop: vi.fn()
  };
  h.relays = [relay('wss://a'), relay('wss://b')];
});
afterEach(() => vi.useRealTimers());

const result = async (ms: number) => {
  let value: any = 'waiting';
  const asked = findSent(ndk, 'id', ['wss://a', 'wss://b']).then((v) => (value = v));
  return { asked, value: () => value, wait: () => vi.advanceTimersByTimeAsync(ms) };
};

describe('findSent', () => {
  it('found on any relay, read past the cache', async () => {
    const r = await result(100);
    const event = { id: 'id' };
    // Our own publish, echoed without a relay, proves nothing.
    on.event(event);
    on.event({ id: 'other' }, h.relays[0]);
    await r.wait();
    expect(r.value()).toBe('waiting');
    on.event(event, h.relays[0]);
    await r.wait();
    expect(r.value()).toEqual({ found: event, answered: true });
    expect(ndk.subscribe.mock.calls[0][1].cacheUsage).toBe('only-relay');
    expect(sub.stop).toHaveBeenCalled();
  });

  it('not there: only once every relay has answered', async () => {
    const r = await result(100);
    sub.eosesSeen.add(h.relays[0]);
    await r.wait();
    expect(r.value()).toBe('waiting');
    sub.eosesSeen.add(h.relays[1]);
    await r.wait();
    expect(r.value()).toEqual({ found: null, answered: true });
  });

  it('one refuses or stays silent: not a sure answer', async () => {
    const r = await result(100);
    sub.eosesSeen.add(h.relays[0]);
    on.closed(h.relays[1]);
    await r.wait();
    expect(r.value()).toEqual({ found: null, answered: false });

    const silent = await result(9000);
    sub.eosesSeen = new Set([h.relays[0]]);
    await silent.wait();
    expect(silent.value()).toEqual({ found: null, answered: false });
  });

  it('none can be reached: no answer, after 4 seconds', async () => {
    h.relays = [relay('wss://a', 1)];
    const r = await result(3900);
    await r.wait();
    expect(r.value()).toBe('waiting');
    await r.wait();
    expect(r.value()).toEqual({ found: null, answered: false });
  });

  it('no relays to ask', async () => {
    expect(await findSent(ndk, 'id', [])).toEqual({ found: null, answered: false });
  });
});
