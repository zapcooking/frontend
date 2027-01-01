import { describe, it, expect, vi, beforeEach } from 'vitest';

const AUTHOR = 'a'.repeat(64);
const NOTE_ID = '1'.repeat(64);
const RECIPE_ID = '2'.repeat(64);
const RELAY_WRITE = 'wss://author.write.example';
const RELAY_OBSERVED = 'wss://observed.example';

const resolveAuthorRelayHintMock = vi.fn();
const buildInboxAwareRelaySetMock = vi.fn();

vi.mock('$lib/nip65Routing', () => ({
  resolveAuthorRelayHint: (...args: unknown[]) => resolveAuthorRelayHintMock(...args),
  buildInboxAwareRelaySet: (...args: unknown[]) => buildInboxAwareRelaySetMock(...args)
}));
vi.mock('$lib/nip89', () => ({
  addClientTagToEvent: vi.fn()
}));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => null
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { buildReactionTags, publishReaction } from './publishReaction';

beforeEach(() => {
  vi.clearAllMocks();
  resolveAuthorRelayHintMock.mockResolvedValue(RELAY_WRITE);
  buildInboxAwareRelaySetMock.mockResolvedValue(null);
});

describe('buildReactionTags (NIP-25)', () => {
  it('emits relay hint and author pubkey on e, hint on p, and k for notes (never a "reply" marker)', () => {
    const tags = buildReactionTags(
      { id: NOTE_ID, kind: 1, pubkey: AUTHOR, tags: [] },
      'note',
      RELAY_WRITE
    );
    expect(tags).toEqual([
      ['e', NOTE_ID, RELAY_WRITE, AUTHOR],
      ['p', AUTHOR, RELAY_WRITE],
      ['k', '1']
    ]);
  });

  it('keeps the author pubkey on e and omits the empty p hint slot when no valid hint exists', () => {
    const tags = buildReactionTags({ id: NOTE_ID, kind: 1111, pubkey: AUTHOR, tags: [] }, 'comment');
    expect(tags).toEqual([
      ['e', NOTE_ID, '', AUTHOR],
      ['p', AUTHOR],
      ['k', '1111']
    ]);
  });

  it('rejects hostile or private pantry relay hints', () => {
    for (const bad of ['http://bad.example', 'ws://bad.example', 'wss://pantry.zap.cooking', 'wss://a b']) {
      expect(
        buildReactionTags({ id: NOTE_ID, kind: 1, pubkey: AUTHOR, tags: [] }, 'note', bad)
      ).toEqual([
        ['e', NOTE_ID, '', AUTHOR],
        ['p', AUTHOR],
        ['k', '1']
      ]);
    }
  });

  it('includes a, e, p (with hint), and k for recipe reactions', () => {
    const tags = buildReactionTags(
      { id: RECIPE_ID, kind: 30023, pubkey: AUTHOR, tags: [['d', 'chili']] },
      'recipe',
      RELAY_WRITE
    );
    expect(tags).toEqual([
      ['a', `30023:${AUTHOR}:chili`, RELAY_WRITE],
      ['e', RECIPE_ID, RELAY_WRITE, AUTHOR],
      ['p', AUTHOR, RELAY_WRITE],
      ['k', '30023']
    ]);
  });
});

describe('publishReaction', () => {
  it('resolves the target author relay hint (passing observed relays as fallback) and signs kind 7 tags', async () => {
    const signSpy = vi.spyOn(NDKEvent.prototype, 'sign').mockImplementation(async function (
      this: NDKEvent
    ) {
      this.id = '9'.repeat(64);
      this.sig = 'f'.repeat(128);
      this.pubkey = 'e'.repeat(64);
      return this.sig;
    });
    const publishSpy = vi
      .spyOn(NDKEvent.prototype, 'publish')
      .mockResolvedValue(new Set() as never);

    try {
      const ndk = { signer: {} };
      const targetEvent = {
        id: NOTE_ID,
        kind: 1,
        pubkey: AUTHOR,
        tags: [],
        relay: { url: RELAY_OBSERVED }
      };

      const result = await publishReaction({
        ndk: ndk as never,
        targetEvent: targetEvent as never,
        emoji: '🔥',
        targetType: 'note'
      });

      expect(resolveAuthorRelayHintMock).toHaveBeenCalledWith(AUTHOR, [RELAY_OBSERVED]);
      expect(result?.kind).toBe(7);
      expect(result?.content).toBe('🔥');
      expect(result?.tags).toEqual([
        ['e', NOTE_ID, RELAY_WRITE, AUTHOR],
        ['p', AUTHOR, RELAY_WRITE],
        ['k', '1']
      ]);
    } finally {
      signSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });
});

describe('a custom emoji', () => {
  it('goes with its picture and its set (NIP-30)', async () => {
    const sign = vi.spyOn(NDKEvent.prototype, 'sign').mockResolvedValue('' as never);
    const publish = vi.spyOn(NDKEvent.prototype, 'publish').mockResolvedValue(new Set() as never);
    const target = { id: NOTE_ID, kind: 1, pubkey: AUTHOR, tags: [] } as never;
    const event = await publishReaction({
      ndk: { signer: {} } as never,
      targetEvent: target,
      emoji: ':soup:',
      custom: { url: 'https://i.example/s.png', set: `30030:${AUTHOR}:food` },
      targetType: 'note'
    });
    expect(event?.content).toBe(':soup:');
    expect(event?.tags).toContainEqual(['emoji', 'soup', 'https://i.example/s.png', `30030:${AUTHOR}:food`]);
    sign.mockRestore();
    publish.mockRestore();
  });
});
