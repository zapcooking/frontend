import { describe, expect, it } from 'vitest';
import { nip19 } from 'nostr-tools';
import type { PendingPublish } from './publishQueue';
import {
  asScheduledItem,
  deletedPack,
  unsentExplanation,
  unsentLink,
  votePollId
} from './unsentItems';
import { previewOf, restoreForComposer } from './scheduledList';
import { withVote, type PollResults } from './polls';

const ME = 'a'.repeat(64);
const item = (kind: number, tags: string[][], content = '', status = 'stopped') =>
  ({
    id: 'q1',
    pubkey: ME,
    eventData: { kind, tags, content, created_at: 1000 },
    relayMode: 'pantry',
    createdAt: 0,
    retryCount: 3,
    lastAttempt: null,
    lastError: null,
    status
  }) as PendingPublish;

describe('unsent items', () => {
  it('a vote opens its poll', () => {
    const vote = item(1018, [
      ['e', 'b'.repeat(64)],
      ['response', 'x']
    ]);
    expect(votePollId(vote)).toBe('b'.repeat(64));
    expect(unsentLink(vote)).toContain('/nevent1');
    expect(unsentExplanation(vote)).toContain('your vote');
    expect(unsentExplanation({ ...vote, status: 'retrying' })).toBe('Waiting to send');
  });

  it('a pack deletion opens its pack, even with a colon in its name', () => {
    const a = `30004:${ME}:pasta: weeknight`;
    const deletion = item(5, [
      ['e', 'c'.repeat(64)],
      ['a', a],
      ['k', '30004']
    ]);
    expect(votePollId(deletion)).toBe(null);
    expect(deletedPack(deletion)).toBe(a);
    const { data } = nip19.decode(unsentLink(deletion)!.split('/').pop()!) as any;
    expect(data).toMatchObject({ pubkey: ME, identifier: 'pasta: weeknight' });
  });

  it('a post goes back to the composer with its pictures, poll and relays', () => {
    const image = 'https://example.com/soup.jpg';
    const note = asScheduledItem(
      item(1, [['imeta', `url ${image}`, 'alt Soup']], `Dinner\n\n${image}`)
    );
    expect(previewOf(note.event)).toMatchObject({
      text: 'Dinner',
      image: { url: image, alt: 'Soup' }
    });
    expect(restoreForComposer(note, 2000)).toMatchObject({
      draft: { content: 'Dinner', media: [{ url: image, alt: 'Soup' }] },
      restore: { relayMode: 'pantry', rescheduling: null }
    });
    const poll = asScheduledItem(
      item(
        1068,
        [
          ['option', '1', 'Soup'],
          ['option', '2', 'Salad'],
          ['polltype', 'singlechoice']
        ],
        'Lunch?'
      )
    );
    expect(restoreForComposer(poll, 2000).restore.poll?.options.map((o) => o.label)).toEqual([
      'Soup',
      'Salad'
    ]);
  });
});

describe('withVote', () => {
  const base: PollResults = {
    counts: new Map([['x', 2]]),
    totalVoters: 2,
    voters: new Set([ME, 'bob']),
    votesByPubkey: new Map([
      [ME, ['x']],
      ['bob', ['x']]
    ])
  };
  it('counts a person once, in place of their earlier vote', () => {
    const r = withVote(base, ME, ['y']);
    expect([r.counts.get('x'), r.counts.get('y'), r.totalVoters]).toEqual([1, 1, 2]);
    expect(withVote(base, 'cat', ['y']).totalVoters).toBe(3);
    expect(base.counts.get('x')).toBe(2);
  });
});
