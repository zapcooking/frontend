import { describe, expect, it, vi } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { aggregatePostEngagementEvents } from './postEngagementDetails';

function event(
  id: string,
  kind: number,
  pubkey: string,
  content = '',
  tags: string[][] = [],
  created_at = 1
): NDKEvent {
  return { id, kind, pubkey, content, tags, created_at } as NDKEvent;
}

describe('aggregatePostEngagementEvents', () => {
  it('groups unique reactors by emoji and normalizes legacy reactions', () => {
    const details = aggregatePostEngagementEvents([
      event('1', 7, 'alice', '+'),
      event('2', 7, 'alice', '+'),
      event('3', 7, 'bob', ''),
      event('4', 7, 'carol', '-'),
      event('5', 7, 'dave', ':custom:')
    ]);

    expect(details.reactions).toEqual([
      { emoji: '❤️', pubkeys: ['alice', 'bob'] },
      { emoji: '👎', pubkeys: ['carol'] }
    ]);
  });

  it('deduplicates reposters and relay URLs', () => {
    const details = aggregatePostEngagementEvents(
      [event('1', 6, 'alice'), event('2', 16, 'alice'), event('3', 6, 'bob')],
      [
        'wss://relay.example/',
        'wss://relay.example',
        'wss://relay.example///',
        'wss://other.example/'
      ]
    );

    expect(details.reposts).toEqual(['alice', 'bob']);
    expect(details.relays).toEqual(['wss://other.example', 'wss://relay.example']);
  });

  it('extracts the sender, amount, and message from zap receipts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const description = JSON.stringify({
      pubkey: 'zapper',
      content: 'Great post',
      tags: [['amount', '42000']]
    });

    const details = aggregatePostEngagementEvents([
      event('zap-1', 9735, 'provider', '', [['description', description]], 10)
    ]);

    expect(details.zaps).toEqual([
      {
        id: 'zap-1',
        pubkey: 'zapper',
        amount: 42,
        timestamp: 10,
        comment: 'Great post'
      }
    ]);
    warn.mockRestore();
  });

  it('excludes context-tagged events when a targetEventId is given', () => {
    const root = 'root'.padEnd(64, '0');
    const target = 'target'.padEnd(64, '1');
    const elsewhere = 'elsewhere'.padEnd(64, '2');
    // Damus-style reaction to `elsewhere` that carries [root, target,
    // elsewhere] — `target` appears only as thread context
    const contextReaction = event(
      'ctx',
      7,
      'alice',
      '🤙',
      [['e', root, 'wss://eden.nostr.land'], ['e', target, ''], ['e', elsewhere, '']]
    );
    const directReaction = event('direct', 7, 'bob', '💯', [['e', target]]);

    const withTarget = aggregatePostEngagementEvents(
      [contextReaction, directReaction],
      [],
      target
    );
    expect(withTarget.reactions).toEqual([{ emoji: '💯', pubkeys: ['bob'] }]);

    const onRoot = aggregatePostEngagementEvents([contextReaction], [], root);
    expect(onRoot.reactions).toEqual([]);

    // The reaction does credit its effective target, `elsewhere`
    const onElsewhere = aggregatePostEngagementEvents([contextReaction], [], elsewhere);
    expect(onElsewhere.reactions).toEqual([{ emoji: '🤙', pubkeys: ['alice'] }]);

    // Without a targetEventId (legacy callers) behavior is unchanged
    const unfiltered = aggregatePostEngagementEvents([contextReaction, directReaction]);
    expect(unfiltered.reactions).toEqual([
      { emoji: '💯', pubkeys: ['bob'] },
      { emoji: '🤙', pubkeys: ['alice'] }
    ]);
  });

  it('aggregates kind:1 quote notes matching the #q tag newest first', () => {
    const target = 'target'.padEnd(64, '9');
    const other = 'other'.padEnd(64, '8');
    const q1 = event('q1', 1, 'alice', 'Great recipe!', [['q', target]], 100);
    const q2 = event('q2', 1, 'bob', 'Trying this tonight', [['q', target]], 200);
    const unrelated = event('q3', 1, 'carol', 'Unrelated', [['q', other]], 300);

    const details = aggregatePostEngagementEvents([q1, q2, unrelated], [], target);
    expect(details.quotes).toEqual([
      { id: 'q2', pubkey: 'bob', content: 'Trying this tonight', timestamp: 200 },
      { id: 'q1', pubkey: 'alice', content: 'Great recipe!', timestamp: 100 }
    ]);
  });
});
