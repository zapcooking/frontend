import { describe, expect, it } from 'vitest';
import { extractImageUrls, pickPhotos } from './foodPhotos';

describe('extractImageUrls', () => {
  it('reads imeta and image tags, then content', () => {
    const urls = extractImageUrls({
      tags: [
        ['imeta', 'url https://img.example/a.jpg', 'm image/jpeg'],
        ['image', 'https://img.example/cover.png'],
        ['t', 'foodstr']
      ],
      content: 'Tonight: https://img.example/b.jpeg?w=800 and a link https://example.com/page'
    });
    expect(urls).toEqual([
      'https://img.example/a.jpg',
      'https://img.example/cover.png',
      'https://img.example/b.jpeg?w=800'
    ]);
  });

  it('ignores non-image tags and values', () => {
    expect(extractImageUrls({ tags: [['imeta', 'url https://v.example/clip.mp4']], content: '' })).toEqual([]);
  });
});

describe('pickPhotos', () => {
  it('dedupes URLs and caps each author', () => {
    const c = (url: string, pubkey: string) => ({ url, pubkey });
    const picked = pickPhotos(
      [c('a1', 'A'), c('a1', 'B'), c('a2', 'A'), c('a3', 'A'), c('b1', 'B'), c('a4', 'A')],
      3
    );
    expect(picked).toEqual(['a1', 'a2', 'a3', 'b1']);
  });

  it('stops at the target count', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ url: `u${i}`, pubkey: `p${i}` }));
    expect(pickPhotos(many, 3, 4)).toHaveLength(4);
  });
});

import { cascadeStep, dealDeck, swapOne } from './foodPhotos';

describe('deck', () => {
  const pool = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];

  it('deals distinct photos starting at the offset', () => {
    expect(dealDeck(pool, 3, 2)).toEqual({ slots: ['p2', 'p3', 'p4'], cursor: 5 });
  });

  it('swaps one slot for a photo that is not already showing', () => {
    let deck = dealDeck(pool, 3);
    for (let i = 0; i < 20; i++) {
      const before = deck.slots.slice();
      deck = swapOne(deck, pool, (n) => i % n);
      const changed = deck.slots.filter((s, j) => s !== before[j]);
      expect(changed).toHaveLength(1);
      expect(new Set(deck.slots).size).toBe(3);
    }
  });

  it('leaves the deck alone when the pool has nothing new', () => {
    const deck = dealDeck(['only'], 2);
    expect(swapOne(deck, ['only'], () => 0)).toBe(deck);
  });

  it('cascades from an overlapping set without ever showing a photo twice', () => {
    // The cached set and the fresh one share photos, in different slots.
    const old = ['a', 'b', 'c', 'd', 'e', 'f'];
    const target = ['f', 'x', 'a', 'y', 'b', 'z'];
    let slots = old;
    for (let i = 0; i < target.length; i++) {
      slots = cascadeStep(slots, target, i);
      expect(new Set(slots).size).toBe(slots.length);
      expect(slots[i]).toBe(target[i]);
    }
    expect(slots).toEqual(target);
  });
});
