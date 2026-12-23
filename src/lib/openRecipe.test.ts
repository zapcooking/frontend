import { describe, it, expect, vi, beforeEach } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

// Which of our relay's recipes are left out in the browser.

const h = vi.hoisted(() => ({
  collect: vi.fn(),
  available: vi.fn(),
  isBlocked: vi.fn(),
  keywordFilter: vi.fn()
}));
vi.mock('$lib/relayCollect', () => ({ collect: h.collect }));
vi.mock('$lib/reads/moderationClient', () => ({
  readsModerationAvailable: h.available,
  isBlockedReadsPointerClient: h.isBlocked,
  isBlockedFromReads: h.keywordFilter
}));

import { openRecipe } from './openRecipe';

const key = generateSecretKey();
const address = { kind: 30023, pubkey: getPublicKey(key), identifier: 'naked-famous' };
const drink = JSON.parse(
  JSON.stringify(
    finalizeEvent(
      { kind: 30023, created_at: 100, tags: [['d', 'naked-famous']], content: 'Naked & Famous' },
      key
    )
  )
);
const READERS = 'wss://relay.myrelay.com';
const open = () =>
  openRecipe({ explicitRelayUrls: [READERS] } as never, address, Promise.resolve(null));

beforeEach(() => {
  h.available.mockReset().mockResolvedValue(true);
  h.isBlocked.mockReset().mockReturnValue(false);
  h.collect.mockReset().mockImplementation(async (url: string, subs: object) => ({
    events: Object.fromEntries(
      Object.keys(subs).map((k) => [
        k,
        k === 'versions' && url === 'wss://feed.zap.cooking' ? [drink] : []
      ])
    ),
    done: Object.fromEntries(Object.keys(subs).map((k) => [k, true])),
    closed: {}
  }));
});

describe('a recipe only our relay has', () => {
  it('opens, checked against the block list but not the keyword filter', async () => {
    const event = await open();
    expect(event?.id).toBe(drink.id);
    expect(event?.content).toBe('Naked & Famous');
    expect(h.isBlocked).toHaveBeenCalledWith({
      pubkey: address.pubkey,
      eventId: drink.id,
      naddr: nip19.naddrEncode(address),
      identifier: 'naked-famous'
    });
    expect(h.keywordFilter).not.toHaveBeenCalled();
  });

  it('stays hidden when blocked, or when the block list is not loaded', async () => {
    h.isBlocked.mockReturnValue(true);
    expect(await open()).toBeNull();
    h.isBlocked.mockReturnValue(false);
    h.available.mockResolvedValue(false);
    expect(await open()).toBeNull();
  });

  it("asks the reader's own relays about a deletion", async () => {
    await open();
    expect(h.collect.mock.calls.map((call: unknown[]) => call[0])).toContain(READERS);
  });
});
