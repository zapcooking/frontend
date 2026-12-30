import { describe, expect, it } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import { BLOCKED_PUBKEYS, isBlockedPubkey } from '$lib/blockedAccounts';
import { HIDDEN_BITES } from './hidden';
import { isDeletedBy, clipKey, fillsFrame, tooLong, whyNotABite, withoutRepeats } from './rules';
import { NOW, ana, ben, clip, sign, type ClipOptions } from './testClip';

const why = (o: ClipOptions, hidden = HIDDEN_BITES) => whyNotABite(clip(o), NOW, hidden);
const many = (n: number) => ['foodstr', ...Array.from({ length: n - 1 }, (_, i) => `tag${i}`)];

describe('which clips qualify', () => {
  const cases: [string, ClipOptions, string | null][] = [
    ['a tagged kind 34236 clip', {}, null],
    ['a tagged kind 22 clip', { kind: 22 }, null],
    ['a long-form video kind', { kind: 34235 }, 'kind'],
    ['a note', { kind: 1 }, 'kind'],
    ['a tag in capitals', { t: ['FoodStr'] }, null],
    ['only food', { t: ['food'] }, 'no cooking tag'],
    ['only foodie and chef', { t: ['foodie', 'chef'] }, 'no cooking tag'],
    ['chef with adult tags', { t: ['chef', 'nsfw', 'nude'] }, 'no cooking tag'],
    ['a cooking tag with an adult tag', { t: ['cooking', 'Nude'] }, 'adult'],
    ['a content warning', { tags: [['content-warning', 'raw meat']] }, 'adult'],
    ['a content warning with no text', { tags: [['content-warning']] }, 'adult'],
    ['an adult word in the title', { title: 'My NSFW dinner' }, 'adult'],
    ['an adult word in the caption', { caption: 'free porn!' }, 'adult'],
    ['part of a word', { title: 'Pornichet market' }, null],
    ['chicken breasts', { t: ['cooking'], title: 'Juicy chicken breasts' }, null],
    ['an off-topic tag', { t: ['foodstr', 'comedy'] }, 'off topic'],
    ['15 tags', { t: many(15) }, null],
    ['16 tags', { t: many(16) }, 'too many tags'],
    ['16 tags, two the same', { t: [...many(15), 'FOODSTR'] }, null],
    ['60.4 seconds', { duration: '60.4' }, null],
    ['60.6 seconds', { duration: '60.6' }, 'too long'],
    ['60.6 seconds, in imeta', { imeta: ['duration 60.6'] }, 'too long'],
    ['no length', {}, null],
    ['dated 10 minutes ahead', { at: NOW + 600 }, null],
    ['dated later than that', { at: NOW + 601 }, 'future'],
    ['an insecure video', { url: 'http://v.example/a.mp4' }, 'no video']
  ];
  for (const [name, options, expected] of cases) {
    it(`${expected ? 'leaves out' : 'keeps'} ${name}`, () => expect(why(options)).toBe(expected));
  }

  it('needs the video in imeta, not in the caption', () => {
    const e = clip({ caption: 'https://v.example/a.mp4' });
    expect(whyNotABite({ ...e, tags: e.tags.filter((t) => t[0] !== 'imeta') }, NOW)).toBe(
      'no video'
    );
  });
  it('a picture is not a video', () => {
    const e = clip();
    const tags = [
      ...e.tags.filter((t) => t[0] !== 'imeta'),
      ['imeta', 'url https://v.example/a.jpg', 'm image/jpeg']
    ];
    expect(whyNotABite({ ...e, tags }, NOW)).toBe('no video');
  });
  it('hides what is on the hidden list', () => {
    const e = clip({ d: 'bad' });
    const none = { pubkeys: [], addresses: [], ids: [] };
    expect(whyNotABite(e, NOW, none)).toBe(null);
    expect(whyNotABite(e, NOW, { ...none, pubkeys: [e.pubkey] })).toBe('hidden');
    expect(whyNotABite(e, NOW, { ...none, ids: [e.id] })).toBe('hidden');
    expect(whyNotABite(e, NOW, { ...none, addresses: [`34236:${e.pubkey}:bad`] })).toBe('hidden');
  });
  it('hides clips by the three blocked accounts and the two hidden from Bites only', () => {
    const blocked = [
      '3c0102537468870c595b65aac0e15869d18e268c055ad044c0aa40db5222b903',
      '22cdf49c0c0b39ab4d7eafb500e1ca69efa7a0c91edf418d9a848b6f18997a67',
      'e859f7912433cf3d3551e07dc31f9c964d4b464e3ff1449ddf0c2fbf8abc8d7f'
    ];
    const bitesOnly = [
      'ddc82ccd725f6af3576f5e236c3ae9fc07519a9caee8c4369030d75a52b7e377',
      '162cea5879eac84cd9054afb298a89503863ce7676e315ef328f9c58605d9499'
    ];
    for (const pubkey of [...blocked, ...bitesOnly]) {
      expect(whyNotABite({ ...clip({}), pubkey }, NOW)).toBe('hidden');
    }
    expect([...HIDDEN_BITES.pubkeys].sort()).toEqual([...blocked, ...bitesOnly].sort());
    // The rest of the site still shows them.
    expect([...BLOCKED_PUBKEYS].sort()).toEqual([...blocked].sort());
    for (const pubkey of bitesOnly) expect(isBlockedPubkey(pubkey)).toBe(false);
  });
  it('a length found only on loading is held to the same limit', () => {
    expect(tooLong(90)).toBe(true);
    expect(tooLong(60.4)).toBe(false);
  });
});

describe('filling the frame', () => {
  const phone = { width: 402, height: 792 };
  it('crops only when that hides 15% or less', () => {
    const shape = (width: number, height: number) => fillsFrame({ width, height }, phone);
    expect(shape(1080, 1920)).toBe(true);
    for (const [w, h] of [
      [720, 1080],
      [1080, 1440],
      [720, 720],
      [1920, 1080]
    ])
      expect(shape(w, h), `${w}x${h}`).toBe(false);
    expect(fillsFrame({ width: 85, height: 100 }, { width: 100, height: 100 })).toBe(true);
    expect(fillsFrame({ width: 84, height: 100 }, { width: 100, height: 100 })).toBe(false);
  });
  it('shows everything until both sizes are known', () => {
    expect(fillsFrame(null, phone)).toBe(false);
    expect(fillsFrame({ width: 1080, height: 1920 }, null)).toBe(false);
    expect(fillsFrame({ width: 0, height: 0 }, phone)).toBe(false);
  });
});

describe('the same clip twice', () => {
  const url = 'https://v.example/same.mp4';
  it('keeps the 34236 copy, even when the 22 is newer', () => {
    const short = clip({ kind: 22, url, at: NOW });
    const addressable = clip({ url, at: NOW - 50 });
    expect(withoutRepeats([short, addressable])).toEqual([addressable]);
  });
  it('matches by file hash too', () => {
    const hash = 'ab12'.repeat(16);
    const a = clip({ imeta: [`x ${hash}`], at: NOW });
    const b = clip({ imeta: [`x ${hash.toUpperCase()}`], at: NOW - 1 });
    expect(withoutRepeats([b, a])).toEqual([a]);
  });
  it('two creators may post the same video', () => {
    expect(withoutRepeats([clip({ url }), clip({ url, key: ben })])).toHaveLength(2);
  });
});

describe('deletion requests', () => {
  const e = clip({ d: 'gone', at: NOW });
  const request = (tags: string[][], at = NOW, key = ana) =>
    sign(key, { kind: 5, created_at: at, tags, content: '' });
  const address = `34236:${getPublicKey(ana)}:gone`;
  it('by id, or by address when dated at or after the version', () => {
    expect(clipKey(e)).toBe(address);
    expect(isDeletedBy(request([['e', e.id]], NOW - 9), e)).toBe(true);
    expect(isDeletedBy(request([['a', address]]), e)).toBe(true);
    expect(isDeletedBy(request([['a', address]], NOW - 1), e)).toBe(false);
  });
  it('only from the creator', () => {
    expect(
      isDeletedBy(
        request(
          [
            ['e', e.id],
            ['a', address]
          ],
          NOW,
          ben
        ),
        e
      )
    ).toBe(false);
  });
});
