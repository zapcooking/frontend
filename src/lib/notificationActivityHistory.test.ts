import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKFilter } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/followListCache', async () => {
  const { writable } = await import('svelte/store');
  return {
    followListReady: writable(false),
    followPubkeysReady: writable(false),
    followListSize: writable(0),
    getFollowedPubkeys: () => new Set<string>(),
    loadFollowListProfiles: async () => new Map()
  };
});
vi.mock('$lib/muteListStore', async () => {
  const { writable } = await import('svelte/store');
  const state = writable({ muteList: null });
  return {
    mutedPubkeys: writable(new Set<string>()),
    muteListStore: {
      subscribe: state.subscribe,
      set: state.set,
      load: vi.fn().mockResolvedValue(undefined)
    }
  };
});
vi.mock('$lib/reads/moderationClient', async () => {
  const { writable } = await import('svelte/store');
  return { readsModerationVersion: writable(0), isBlockedReadsPointerClient: () => false };
});
vi.mock('$lib/relayListCache', () => ({ getInboxRelays: async () => [] }));
vi.mock('$lib/hellthreadFilterSettings', async () => {
  const { readable } = await import('svelte/store');
  return { hellthreadThreshold: readable(100) };
});
vi.mock('$lib/native/notifications', () => ({
  checkNotificationPermissions: vi.fn().mockResolvedValue('granted'),
  sendImmediateNotification: vi.fn().mockResolvedValue(true)
}));

import { mutedPubkeys as mutedPubkeysStore, muteListStore } from '$lib/muteListStore';
import { userPublickey } from '$lib/nostr';
import { notifications, type Notification } from '$lib/notificationStore';
import {
  ACTIVITY_HISTORY_LIMIT,
  activityHistory,
  chartNotifications,
  ensureActivityHistory7d
} from './notificationActivityHistory';

// The real store is derived (read-only); the mock above is writable.
const mutedPubkeys = mutedPubkeysStore as unknown as Writable<Set<string>>;

// A fresh account per test: the week is kept per account, so nothing carries over between them.
let ME: string;
let account = 0;
const SENDER = 'b'.repeat(64);
const ZAPPER = 'c'.repeat(64);
const RELAY_A = 'wss://relay-a';
const RELAY_B = 'wss://relay-b';
const RELAY_C = 'wss://relay-c';
let NOW: number;

let handlers: Map<string, (...args: unknown[]) => void>;
let stop: ReturnType<typeof vi.fn>;
let subscribe: ReturnType<typeof vi.Mock>;
let ndk: NDK;

function event(
  id: string,
  kind: number,
  pubkey = SENDER,
  tags: string[][] = [['p', ME]],
  createdAt = NOW
): NDKEvent {
  return { id, kind, pubkey, tags, content: '', created_at: createdAt } as NDKEvent;
}

function zapReceipt(id: string, sats: number): NDKEvent {
  return event(id, 9735, ZAPPER, [
    ['p', ME],
    ['e', 'note'],
    ['bolt11', 'lnbc-not-an-invoice'],
    [
      'description',
      JSON.stringify({ pubkey: SENDER, content: '', tags: [['amount', String(sats * 1000)]] })
    ]
  ]);
}

function send(e: NDKEvent, relay = RELAY_A) {
  handlers.get('event')!(e, { url: relay });
}

/** A copy of an id another relay already sent. */
function dupe(id: string, relay = RELAY_A) {
  handlers.get('event:dup')!(id, { url: relay }, 0, {});
}

/**
 * Start a forced fetch and wait until it has asked the relays. Resolves to a function that
 * settles when the fetch does: returning the fetch's own promise would wait for it here.
 */
async function start(): Promise<() => Promise<void>> {
  const run = ensureActivityHistory7d(ndk, ME, true);
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
  return () => run;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('document', { hidden: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('offline');
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mutedPubkeys.set(new Set());
  (muteListStore as unknown as { set: (v: unknown) => void }).set({ muteList: null });
  account++;
  ME = account.toString(16).padStart(64, '0');
  userPublickey.set(ME);
  notifications.clear();
  NOW = Math.floor(Date.now() / 1000);
  handlers = new Map();
  stop = vi.fn();
  subscribe = vi.fn(() => ({
    on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
    stop
  }));
  ndk = { fetchEvents: async () => new Set(), subscribe } as unknown as NDK;
});

afterEach(() => {
  // What each fetch left pending (its own caps, the relay-set timeout) is dropped, not run.
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the activity charts\u2019 week', () => {
  it('asks the relays once, with a filter per chart', async () => {
    const done = await start();
    const [filters, opts] = subscribe.mock.calls[0] as [
      NDKFilter[],
      { closeOnEose: boolean; cacheUsage: string }
    ];
    expect(opts).toEqual({ closeOnEose: true, cacheUsage: 'ONLY_RELAY' });
    expect(filters.map((f) => f.kinds)).toEqual([[9735], [1, 1111], [1111], [7, 6, 16]]);
    for (const f of filters) {
      expect(f.limit).toBe(ACTIVITY_HISTORY_LIMIT);
      expect(f.since).toBeGreaterThanOrEqual(NOW - 7 * 86400 - 5);
      expect(f.since).toBeLessThanOrEqual(NOW - 7 * 86400 + 5);
    }
    // Notes ask both of the list's routes: a comment on a recipe tags its root author with P.
    expect(filters.map((f) => f['#p'])).toEqual([[ME], [ME], undefined, [ME]]);
    expect(filters[2]['#P']).toEqual([ME]);

    handlers.get('eose')!();
    await done();
    expect(stop).toHaveBeenCalled();
  });

  it('keeps its week apart from the list, and counts what the list would show', async () => {
    const done = await start();
    send(event('own', 1, ME));
    // A hellthread: hidden by the list, so never counted.
    send(
      event(
        'hell',
        1,
        SENDER,
        Array.from({ length: 100 }, (_, i) => ['p', `x${i}`])
      )
    );
    send(
      event('reply', 1, SENDER, [
        ['e', 'root', '', 'root'],
        ['p', ME]
      ])
    );
    send(
      event('comment', 1111, SENDER, [
        ['E', 'root', '', 'root'],
        ['P', ME],
        ['e', 'parent']
      ])
    );
    send(
      event('react', 7, SENDER, [
        ['e', 'note'],
        ['p', ME]
      ])
    );
    send(
      event('repost', 6, SENDER, [
        ['e', 'note'],
        ['p', ME]
      ])
    );
    send(zapReceipt('zap', 210));
    handlers.get('eose')!();
    await done();

    // Nothing reached the list: no row, no unread, nothing to page through.
    expect(get(notifications)).toEqual([]);

    const history = get(activityHistory)!;
    expect(history.pubkey).toBe(ME);
    expect(history.items.map((n) => n.id).sort()).toEqual([
      'comment',
      'react',
      'reply',
      'repost',
      'zap'
    ]);
    expect(history.items.find((n) => n.id === 'comment')?.type).toBe('comment');
    expect(history.items.find((n) => n.id === 'zap')?.amount).toBe(210);
    expect(history.items.find((n) => n.id === 'zap')?.fromPubkey).toBe(SENDER);
    expect(history.horizon).toEqual({});

    expect(
      get(chartNotifications)
        .map((n) => n.id)
        .sort()
    ).toEqual(['comment', 'react', 'reply', 'repost', 'zap']);
  });

  it('leaves out a muted sender as the list does, the zapper and not the receipt\u2019s service', async () => {
    const done = await start();
    send(
      event('reply', 1, SENDER, [
        ['e', 'root', '', 'root'],
        ['p', ME]
      ])
    );
    send(zapReceipt('zap', 21));
    handlers.get('eose')!();
    await done();
    expect(get(chartNotifications)).toHaveLength(2);

    mutedPubkeys.set(new Set([ZAPPER]));
    expect(get(chartNotifications)).toHaveLength(2);

    mutedPubkeys.set(new Set([SENDER]));
    expect(get(chartNotifications)).toEqual([]);
  });

  it('counts once what the list already shows and the week also found', async () => {
    const inList: Notification = {
      id: 'both',
      type: 'comment',
      fromPubkey: SENDER,
      createdAt: NOW,
      read: false
    };
    notifications.add(inList, ME);
    const done = await start();
    send(
      event('both', 1, SENDER, [
        ['e', 'root', '', 'root'],
        ['p', ME]
      ])
    );
    send(
      event('only-the-week', 7, SENDER, [
        ['e', 'note'],
        ['p', ME]
      ])
    );
    handlers.get('eose')!();
    await done();

    expect(
      get(chartNotifications)
        .map((n) => n.id)
        .sort()
    ).toEqual(['both', 'only-the-week']);
    expect(get(activityHistory)!.items.map((n) => n.id)).toEqual(['both', 'only-the-week']);
  });

  it('is ignored once another account is signed in', async () => {
    const done = await start();
    send(
      event('reply', 1, SENDER, [
        ['e', 'root', '', 'root'],
        ['p', ME]
      ])
    );
    handlers.get('eose')!();
    await done();
    expect(get(chartNotifications)).toHaveLength(1);

    userPublickey.set('f'.repeat(64));
    expect(get(chartNotifications)).toEqual([]);
  });

  it('closes a fetch whose relays never say EOSE', async () => {
    const done = await start();
    send(
      event('reply', 1, SENDER, [
        ['e', 'root', '', 'root'],
        ['p', ME]
      ])
    );
    await vi.advanceTimersByTimeAsync(6000);
    await done();
    expect(stop).toHaveBeenCalled();
    expect(get(activityHistory)!.items.map((n) => n.id)).toEqual(['reply']);
  });
});

describe('a relay that was cut off', () => {
  it('caps its series at its oldest event; an uncapped relay does not', async () => {
    const done = await start();
    const oldest = NOW - 60 - (ACTIVITY_HISTORY_LIMIT - 1) * 30;
    for (let i = 0; i < ACTIVITY_HISTORY_LIMIT; i++) {
      send(
        event(
          `a${i}`,
          7,
          SENDER,
          [
            ['e', 'note'],
            ['p', ME]
          ],
          NOW - 60 - i * 30
        ),
        RELAY_A
      );
    }
    for (let i = 0; i < 200; i++) {
      send(
        event(
          `b${i}`,
          7,
          SENDER,
          [
            ['e', 'note'],
            ['p', ME]
          ],
          NOW - 120 - i * 60
        ),
        RELAY_B
      );
    }
    for (let i = 0; i < 10; i++) {
      send(
        event(
          `r${i}`,
          1,
          SENDER,
          [
            ['e', 'note', '', 'root'],
            ['p', ME]
          ],
          NOW - 120 - i * 600
        ),
        RELAY_A
      );
    }
    handlers.get('eose')!();
    await done();

    expect(get(activityHistory)!.horizon).toEqual({ reactions: oldest });
    expect(get(activityHistory)!.items).toHaveLength(ACTIVITY_HISTORY_LIMIT + 200 + 10);
  });

  it('three relays of 200 different events each are a complete week', async () => {
    const done = await start();
    for (const relay of [RELAY_A, RELAY_B, RELAY_C]) {
      for (let i = 0; i < 200; i++) {
        send(
          event(
            `${relay}-${i}`,
            7,
            SENDER,
            [
              ['e', 'note'],
              ['p', ME]
            ],
            NOW - 60 - i * 30
          ),
          relay
        );
      }
    }
    handlers.get('eose')!();
    await done();
    expect(get(activityHistory)!.horizon).toEqual({});
    expect(get(activityHistory)!.items).toHaveLength(600);
  });

  it('counts every copy a relay sent: duplicates, the user\u2019s own, and what is muted', async () => {
    const done = await start();
    const oldest = NOW - 60 - (ACTIVITY_HISTORY_LIMIT - 1) * 30;
    for (let i = 0; i < ACTIVITY_HISTORY_LIMIT; i++) {
      const id = `x${i}`;
      // The first relay sent them, the second sent the same events again.
      send(
        event(
          id,
          7,
          SENDER,
          [
            ['e', 'note'],
            ['p', ME]
          ],
          NOW - 60 - i * 30
        ),
        RELAY_A
      );
      dupe(id, RELAY_B);
      if (i < 200) dupe(id, RELAY_C);
    }
    // Half of a full answer from the user's own account: not a row, but it used the limit.
    for (let i = 0; i < ACTIVITY_HISTORY_LIMIT / 2; i++) {
      send(
        event(
          `own${i}`,
          7,
          ME,
          [
            ['e', 'note'],
            ['p', ME]
          ],
          NOW - 60 - i * 30
        ),
        RELAY_A
      );
    }
    handlers.get('eose')!();
    await done();

    const { horizon, items } = get(activityHistory)!;
    expect(horizon).toEqual({ reactions: oldest });
    expect(items.filter((n) => n.id.startsWith('own'))).toEqual([]);
  });
});

describe('when it is asked for', () => {
  it('one fetch at a time, and none again within the minute', async () => {
    const first = ensureActivityHistory7d(ndk, ME, true);
    const second = ensureActivityHistory7d(ndk, ME, true);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
    handlers.get('eose')!();
    await Promise.all([first, second]);
    expect(subscribe).toHaveBeenCalledTimes(1);

    await ensureActivityHistory7d(ndk, ME);
    expect(subscribe).toHaveBeenCalledTimes(1);

    // Forced past the minute: asked again.
    ensureActivityHistory7d(ndk, ME, true);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
    handlers.get('eose')!();
  });

  it('drops what has aged out of the week, and keeps the rest', async () => {
    const done = await start();
    send(
      event(
        'old',
        7,
        SENDER,
        [
          ['e', 'note'],
          ['p', ME]
        ],
        NOW - 6 * 86400
      )
    );
    handlers.get('eose')!();
    await done();
    expect(get(activityHistory)!.items.map((n) => n.id)).toEqual(['old']);

    vi.setSystemTime(new Date(Date.now() + 2 * 86400 * 1000));
    const again = ensureActivityHistory7d(ndk, ME, true);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
    send(
      event(
        'new',
        7,
        SENDER,
        [
          ['e', 'note'],
          ['p', ME]
        ],
        NOW
      )
    );
    handlers.get('eose')!();
    await again;
    expect(get(activityHistory)!.items.map((n) => n.id)).toEqual(['new']);
  });
});
