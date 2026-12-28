import { describe, expect, it } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { reactionKey, reactionOf } from './customEmoji';
import { aggregateReactions } from './reactionAggregator';

const chef = (id: string, pubkey: string, url: string) =>
  ({ id, pubkey, content: ':chef:', tags: [['emoji', 'chef', url]] }) as unknown as NDKEvent;

describe('aggregateReactions', () => {
  it('counts one custom emoji name with two pictures as two reactions', () => {
    const one = 'https://i.example/one.png';
    const two = 'https://i.example/two.png';
    const { groups, userReactions } = aggregateReactions(
      [chef('1', 'alice', one), chef('2', 'bob', two), chef('3', 'carol', two)],
      'alice'
    );
    expect(groups).toEqual([
      { emoji: ':chef:', url: two, count: 2, userReacted: false },
      { emoji: ':chef:', url: one, count: 1, userReacted: true }
    ]);
    expect([...userReactions]).toEqual([reactionKey(':chef:', one)]);
    expect(reactionOf([...userReactions][0])).toEqual({ emoji: ':chef:', url: one });
    expect(reactionOf('❤️')).toEqual({ emoji: '❤️' });
  });
});
