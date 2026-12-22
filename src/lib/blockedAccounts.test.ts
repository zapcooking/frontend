import { describe, expect, it, vi } from 'vitest';
import NDK, { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import {
  BLOCKED_PUBKEYS,
  dropBlockedEvents,
  hideBlockedProfiles,
  isBlockedEvent,
  isBlockedPubkey,
  type BlockableEvent
} from './blockedAccounts';
import { HIDDEN_BITES } from './bites/hidden';
import { ONLYFOOD_BLOCKED_PUBKEYS } from './onlyFoodStopgap';
import { FakeWebSocket, relay } from './landing/fakeRelay.testutil';
import { PrimalCacheService } from './primalCache';
import { collect } from './relayCollect';
import { evaluateReadsContent } from './reads/moderation';

const [SPAM] = BLOCKED_PUBKEYS;
const COOK = 'a'.repeat(64);
const note = (pubkey: string) => ({
  id: 'f'.repeat(64),
  pubkey,
  kind: 1,
  created_at: 1_700_000_000,
  tags: [] as string[][],
  content: 'made-up note',
  sig: ''
});
const repost = (content: string, tags: string[][] = [], kind = 6) => ({
  ...note(COOK),
  kind,
  content,
  tags
});

vi.mock('$app/environment', () => ({ browser: false, dev: false, building: false }));

describe('the block list', () => {
  it('holds the three accounts, as lowercase hex', () => {
    expect(BLOCKED_PUBKEYS.size).toBe(3);
    for (const pubkey of BLOCKED_PUBKEYS) expect(pubkey).toMatch(/^[0-9a-f]{64}$/);
  });

  it('feeds the food feed, Bites and article lists', () => {
    for (const pubkey of BLOCKED_PUBKEYS) {
      expect(ONLYFOOD_BLOCKED_PUBKEYS.has(pubkey)).toBe(true);
      expect(HIDDEN_BITES.pubkeys).toContain(pubkey);
      expect(evaluateReadsContent(note(pubkey)).blocked).toBe(true);
      const article = { ...note(pubkey), kind: 30023, tags: [['d', 'soup']] };
      expect(evaluateReadsContent(article).blocked).toBe(true);
    }
    const fine = { ...note(COOK), kind: 30023, tags: [['d', 'soup']] };
    expect(evaluateReadsContent(fine).blocked).toBe(false);
  });

  it('reads keys in any case and survives junk', () => {
    expect(isBlockedPubkey(SPAM.toUpperCase())).toBe(true);
    for (const junk of [undefined, null, 7, '', COOK]) expect(isBlockedPubkey(junk)).toBe(false);
  });
});

describe('which events are blocked', () => {
  const cases: [string, BlockableEvent | null, boolean][] = [
    ['their own note', note(SPAM), true],
    ["someone else's note", note(COOK), false],
    ['a note that mentions them', { ...note(COOK), tags: [['p', SPAM]] }, false],
    ['a repost carrying their note', repost(JSON.stringify(note(SPAM))), true],
    ['a kind 16 repost of theirs', repost(JSON.stringify(note(SPAM)), [], 16), true],
    [
      'an empty repost naming them',
      repost('', [
        ['e', 'x'],
        ['p', SPAM]
      ]),
      true
    ],
    ['a repost of another cook', repost(JSON.stringify(note(COOK))), false],
    ['a repost with broken content', repost('{oops'), false],
    ['their repost of another cook', { ...repost(JSON.stringify(note(COOK))), pubkey: SPAM }, true],
    ['a zap they sent', { ...note(COOK), kind: 9735, tags: [['P', SPAM]] }, true],
    [
      'a zap they sent, named only in the request',
      { ...note(COOK), kind: 9735, tags: [['description', JSON.stringify(note(SPAM))]] },
      true
    ],
    ['a zap to them', { ...note(COOK), kind: 9735, tags: [['p', SPAM]] }, false],
    ['nothing', null, false]
  ];
  for (const [name, event, blocked] of cases) {
    it(name, () => expect(isBlockedEvent(event)).toBe(blocked));
  }
});

describe('NDK subscriptions', () => {
  const heard = (events: ReturnType<typeof note>[], fromCache: boolean) => {
    const ndk = new NDK({ explicitRelayUrls: [] });
    const sub = new NDKSubscription(ndk, { kinds: [1] });
    const got: string[] = [];
    sub.on('event', (e: NDKEvent) => got.push(e.pubkey));
    for (const e of events) sub.eventReceived(new NDKEvent(ndk, e), undefined, fromCache);
    return got;
  };

  it('drop blocked events, from relays and from the cache, and keep the rest', () => {
    const cook = finalizeEvent(
      { kind: 1, created_at: 1_700_000_000, tags: [], content: 'made-up note' },
      generateSecretKey()
    );
    const events = [note(SPAM), cook as ReturnType<typeof note>];
    expect(heard([note(SPAM)], true)).toEqual([SPAM]);
    dropBlockedEvents(NDKSubscription);
    const once = NDKSubscription.prototype.eventReceived;
    dropBlockedEvents(NDKSubscription);
    expect(NDKSubscription.prototype.eventReceived).toBe(once);
    expect(heard(events, true)).toEqual([cook.pubkey]);
    expect(heard(events, false)).toEqual([cook.pubkey]);
  });
});

describe('where it is wired in', () => {
  it('$lib/nostr installs it on NDK', async () => {
    const before = NDKSubscription.prototype.eventReceived;
    NDKSubscription.prototype.eventReceived = function () {};
    try {
      vi.resetModules();
      await import('./nostr');
      expect(NDKSubscription.prototype.eventReceived).toHaveProperty('dropsBlocked', true);
    } finally {
      NDKSubscription.prototype.eventReceived = before;
    }
  });

  it('one-shot relay reads leave their events out', async () => {
    relay('wss://made-up.example', [note(SPAM), { ...note(COOK), id: 'e'.repeat(64) }]);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const { events } = await collect(
      'wss://made-up.example',
      { notes: { kinds: [1] } },
      { timeoutMs: 500 }
    );
    vi.unstubAllGlobals();
    expect(events.notes.map((e) => e.pubkey)).toEqual([COOK]);
  });

  it('Primal answers leave out their notes and profiles', () => {
    const pending = { profiles: [], events: [] as { pubkey: string }[] };
    const cache = Object.assign(Object.create(PrimalCacheService.prototype), {
      pendingRequests: new Map([['r', pending]])
    });
    for (const pubkey of [SPAM, COOK]) {
      cache.handleMessage(['EVENT', 'r', note(pubkey)]);
      cache.handleMessage(['EVENT', 'r', { ...note(pubkey), kind: 0, content: '{"name":"x"}' }]);
    }
    expect(pending.events.map((e) => e.pubkey)).toEqual([COOK]);
    expect(pending.profiles).toMatchObject([{ pubkey: COOK }]);
  });
});

describe('saved profiles', () => {
  it('are not read for a blocked account', async () => {
    const fetchProfile = vi.fn(async (_pubkey: string): Promise<{ name: string } | null> => ({
      name: 'saved'
    }));
    const adapter = { fetchProfile };
    hideBlockedProfiles(adapter);
    expect(await adapter.fetchProfile(SPAM)).toBe(null);
    expect(fetchProfile).not.toHaveBeenCalled();
    expect(await adapter.fetchProfile(COOK)).toEqual({ name: 'saved' });
  });
});
