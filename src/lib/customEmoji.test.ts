import { describe, expect, it } from 'vitest';
import { buildPacks, emojiTagsFor, emojiUrls, reactionUrl, setRefs, splitCustomEmoji } from './customEmoji';

const PK = 'a'.repeat(64);
const url = (n: string) => `https://img.example/${n}.png`;
const tag = (n: string, u = url(n)) => ['emoji', n, u];
const set = (d: string, tags: string[][], created_at = 1) => ({
  kind: 30030, pubkey: PK, created_at, tags: [['d', d], ...tags]
});

describe('custom emoji in text', () => {
  const urls = emojiUrls([tag('soup'), tag('a-b_C')]);
  it('is cut out where the event has a picture for it, and only there', () => {
    expect(splitCustomEmoji('Hot :soup::a-b_C: at 10:30:45 :nope:', urls)).toEqual([
      { text: 'Hot ' },
      { text: ':soup:', url: url('soup') },
      { text: ':a-b_C:', url: url('a-b_C') },
      { text: ' at 10:30:45 :nope:' }
    ]);
    expect(splitCustomEmoji('10:30:soup:', urls)[1]).toEqual({ text: ':soup:', url: url('soup') });
    expect(splitCustomEmoji(':soup:', new Map())).toEqual([{ text: ':soup:' }]);
  });

  it('takes no picture but an https one, and no name the NIP rules out', () => {
    const bad = [tag('x', 'http://img.example/x.png'), tag('y', 'javascript:alert(1)'), tag('a b'), ['emoji', 'z']];
    expect(emojiUrls(bad).size).toBe(0);
    expect(emojiUrls(undefined).size).toBe(0);
  });

  it('is a reaction only when it is all of it', () => {
    expect(reactionUrl(' :soup: ', [tag('soup')])).toBe(url('soup'));
    expect(reactionUrl(':soup: yes', [tag('soup')])).toBeUndefined();
    expect(reactionUrl(':soup:', [tag('stew')])).toBeUndefined();
  });

  it('is tagged once each, with its set', () => {
    const known = [{ shortcode: 'soup', url: url('soup'), set: `30030:${PK}:food` }, { shortcode: 'pie', url: url('pie') }];
    expect(emojiTagsFor(':soup: :soup: :pie: :other:', known)).toEqual([
      ['emoji', 'soup', url('soup'), `30030:${PK}:food`],
      ['emoji', 'pie', url('pie')]
    ]);
    expect(emojiTagsFor('pie', known)).toEqual([]);
  });
});

describe('a person\'s packs', () => {
  const ref = (d: string, relay?: string) => ['a', `30030:${PK}:${d}`, ...(relay ? [relay] : [])];
  it('are the list, then its sets in order, newest version, a name used once', () => {
    const list = { kind: 10030, pubkey: PK, tags: [ref('b:2', 'wss://r.example'), tag('soup'), ref('gone'), ref('a')] };
    expect(setRefs(list).map((r) => [r.d, r.relay])).toEqual([['b:2', 'wss://r.example'], ['gone', undefined], ['a', undefined]]);
    const packs = buildPacks(list, [
      set('a', [tag('pie')]),
      set('b:2', [tag('old')], 1),
      set('b:2', [['title', 'Bakes'], tag('soup', url('other')), tag('bun')], 2),
      set('not-in-the-list', [tag('x')])
    ]);
    expect(packs).toEqual([
      { title: 'My emoji', emojis: [{ shortcode: 'soup', url: url('soup') }] },
      { title: 'Bakes', emojis: [{ shortcode: 'bun', url: url('bun'), set: `30030:${PK}:b:2` }] },
      { title: 'a', emojis: [{ shortcode: 'pie', url: url('pie'), set: `30030:${PK}:a` }] }
    ]);
    expect(buildPacks(null, [])).toEqual([]);
  });
});
