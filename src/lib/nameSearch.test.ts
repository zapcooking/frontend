import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writable } from 'svelte/store';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';

const HOUSE = 'be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a';

// The NDK instance nameSearch talks to: capture the subscription calls so
// tests can assert the filter and drive events/eose by hand.
const subscribeMock = vi.fn(() => {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  return {
    __handlers: handlers,
    on: (name: string, cb: (arg?: unknown) => void) => {
      handlers[name] = cb;
    },
    stop: vi.fn()
  };
});
const mockInstance = { subscribe: subscribeMock };
const ndkStore = writable(mockInstance);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({ ndk: ndkStore }));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: { fromRelayUrls: vi.fn(() => ({})) },
  NDKSubscriptionCacheUsage: { ONLY_RELAY: 'ONLY_RELAY' }
}));

function lastSub() {
  const call = subscribeMock.mock.calls.at(-1)!;
  const filter = call[0];
  const sub = subscribeMock.mock.results.at(-1)!.value;
  return { filter, sub, handlers: sub.__handlers };
}

function signedEvent(sk: Uint8Array, content: string, createdAt = 1_700_000_000): any {
  return finalizeEvent({ kind: 0, created_at: createdAt, tags: [], content }, sk) as any;
}

let mod: typeof import('$lib/nameSearch');

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  mod = await import('$lib/nameSearch');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cleanQuery', () => {
  it('strips relay instructions, exclusions and quote tokens', () => {
    expect(mod.cleanQuery('include:spam alice')).toBe('alice');
    expect(mod.cleanQuery(`observer:${'a'.repeat(64)} alice`)).toBe('alice');
    expect(mod.cleanQuery('sort:rank alice')).toBe('alice');
    // a lone exclusion cleans to nothing, which asks nobody
    expect(mod.cleanQuery('-alice')).toBe('');
  });

  it('drops short queries at the searchNames gate', async () => {
    const p = mod.searchNames('a');
    expect(await p).toEqual([]);
    expect(subscribeMock).not.toHaveBeenCalled();
  });
});

describe('searchFor', () => {
  it('adds the observer token for the Brainstorm relay only', () => {
    expect(mod.searchFor(mod.SEARCH_RELAY, 'alice')).toBe(`alice observer:${HOUSE}`);
    expect(mod.searchFor('wss://search.nos.today', 'alice')).toBe('alice');
    expect(mod.searchFor('wss://search.nostrarchives.com', 'alice')).toBe('alice');
  });
});

describe('searchNames filter shape', () => {
  it('sends kinds [0], the cleaned query with the observer token, and the limit', async () => {
    const p = mod.searchNames('alice', 5);
    const { filter } = lastSub();
    expect(filter).toEqual({ kinds: [0], search: `alice observer:${HOUSE}`, limit: 5 });
    expect(filter).toEqual({ kinds: [0], search: `alice observer:${HOUSE}`, limit: 5 });
    // the exact shape cannot carry anything about the person typing: the
    // only 64-hex token in it is the house observer
    const { sub } = lastSub();
    sub.__handlers.eose();
    await p;
  });
});

describe('toResults via searchNames', () => {
  const skA = generateSecretKey();
  const skB = generateSecretKey();

  it('drops a forged event (parsed from JSON, then tampered)', async () => {
    const real = signedEvent(skA, '{"name":"Honest"}');
    // Parse from JSON first: copying a freshly signed event with
    // Object.assign carries nostr-tools' cached "verified" mark and the
    // forgery would pass.
    const forged = JSON.parse(JSON.stringify(real));
    forged.content = '{"name":"Forged"}';
    const p = mod.searchNames('alice');
    const { handlers } = lastSub();
    handlers.event?.({ rawEvent: () => forged });
    handlers.event?.({ rawEvent: () => real });
    handlers.eose?.();
    const results = await p;
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('Honest');
  });

  it('counts only kind 0 with a 64-hex key; one per key, newest wins, relay order, capped', async () => {
    const skC = generateSecretKey();
    const p = mod.searchNames('alice', 2);
    const { handlers } = lastSub();
    handlers.event?.({ rawEvent: () => signedEvent(skA, '{"name":"A old"}', 1_700_000_000) });
    handlers.event?.({ rawEvent: () => signedEvent(skA, '{"name":"A new"}', 1_700_000_100) });
    handlers.event?.({ rawEvent: () => signedEvent(skB, '{"name":"B"}') });
    handlers.event?.({ rawEvent: () => ({ ...signedEvent(skC, '{"name":"C"}'), kind: 1 }) });
    handlers.event?.({ rawEvent: () => ({ ...signedEvent(skC, '{"name":"C bad key"}'), pubkey: 'nothex' }) });
    handlers.eose?.();
    const results = await p;
    // limit 2, relay order kept: A (newest of the two) then B; C dropped twice
    expect(results.map((r) => r.name)).toEqual(['A new', 'B']);
    expect(results).toHaveLength(2);
  });

  it('nulls a picture of javascript: or data:', async () => {
    const skEvil = generateSecretKey();
    const p = mod.searchNames('alice');
    const { handlers } = lastSub();
    handlers.event?.({ rawEvent: () => signedEvent(skEvil, '{"name":"Evil","picture":"javascript:alert(1)"}') });
    handlers.eose?.();
    const results = await p;
    expect(results[0].picture).toBeNull();
  });
});

describe('searchNames failure handling', () => {
  it('a relay that never answers returns [] and the next call within 30 s does not ask again', async () => {
    const first = mod.searchNames('bob');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await first).toEqual([]);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    const second = mod.searchNames('bob');
    expect(await second).toEqual([]);
    expect(subscribeMock).toHaveBeenCalledTimes(1); // still one ask
  });
});
