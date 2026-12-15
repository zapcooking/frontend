import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));

import { buildThreadReplyTags } from './noteDrafts';
import { parseZapSplitTags, hasZapSplits, allocateZapSplitAmounts } from './zapSplits';
import { buildHighlightTags, parseHighlightEvent } from './highlights';
import { parseImetaTag, parseNip68PictureEvent, eventHasMedia } from './nip68';
import { parsePinnedNoteIds, buildPinnedNoteTags } from './pinnedNotes';
import { parseNip05Identifier, formatNip05Display } from './nip05Verify';
import { parseBookmarkFolderEvent, buildBookmarkFolderTags } from './bookmarkFolders';
import { normalizeNpubToHex } from './accounts';
import { nip19 } from 'nostr-tools';

const PK_A = 'a'.repeat(64);
const PK_B = 'b'.repeat(64);
const PK_C = 'c'.repeat(64);
const ID_1 = '1'.repeat(64);
const ID_2 = '2'.repeat(64);

describe('NIP-10 multi-post thread tags', () => {
  it('tags post 2 with root only and post 3+ with root and reply', () => {
    expect(buildThreadReplyTags(ID_1, ID_1, PK_A)).toEqual([
      ['e', ID_1, '', 'root'],
      ['p', PK_A]
    ]);
    expect(buildThreadReplyTags(ID_1, ID_2, PK_A, 'wss://nos.lol')).toEqual([
      ['e', ID_1, 'wss://nos.lol', 'root'],
      ['e', ID_2, 'wss://nos.lol', 'reply'],
      ['p', PK_A]
    ]);
  });
});

describe('NIP-57 Zap Splits', () => {
  it('parses weighted zap tags, merges duplicate pubkeys, and ignores invalid pubkeys', () => {
    const splits = parseZapSplitTags([
      ['zap', PK_A, 'wss://nos.lol', '2'],
      ['zap', PK_B, 'wss://relay.primal.net', '1'],
      ['zap', PK_A, '', '1'],
      ['zap', 'not-a-pubkey', 'wss://nos.lol', '5'],
      ['p', PK_C]
    ]);
    expect(splits).toEqual([
      { pubkey: PK_A, relay: 'wss://nos.lol', weight: 3 },
      { pubkey: PK_B, relay: 'wss://relay.primal.net', weight: 1 }
    ]);
    expect(hasZapSplits([['zap', PK_A, '', '2'], ['zap', PK_B, '', '1']])).toBe(true);
  });

  it('falls back to equal weights when weights are omitted', () => {
    const splits = parseZapSplitTags([
      ['zap', PK_A, 'wss://nos.lol'],
      ['zap', PK_B, 'wss://nos.lol'],
      ['zap', PK_C, 'wss://nos.lol']
    ]);
    expect(splits.map((s) => s.weight)).toEqual([1, 1, 1]);
  });

  it('allocates exact satoshi totals using largest-remainder apportionment', () => {
    const splits = [
      { pubkey: PK_A, relay: '', weight: 1 },
      { pubkey: PK_B, relay: '', weight: 1 },
      { pubkey: PK_C, relay: '', weight: 1 }
    ];
    const alloc = allocateZapSplitAmounts(100, splits);
    expect(alloc.reduce((sum, a) => sum + a.amountSats, 0)).toBe(100);
    expect(alloc.map((a) => a.amountSats)).toEqual([34, 33, 33]);
  });
});

describe('NIP-84 Highlights (kind:9802)', () => {
  it('builds and parses highlight tags cleanly', () => {
    const tags = buildHighlightTags({
      text: 'Toast the cumin seeds dry for 45 seconds.',
      comment: 'Game changer for flavor!',
      context: 'Before adding oil, toast the cumin seeds dry for 45 seconds.',
      addressTag: `30023:${PK_A}:spicy-dal`,
      eventId: ID_1,
      authorPubkey: PK_A,
      sourceUrl: 'https://zap.cooking/recipe/spicy-dal'
    });
    const parsed = parseHighlightEvent({
      id: ID_2,
      pubkey: PK_B,
      content: 'Toast the cumin seeds dry for 45 seconds.',
      tags,
      created_at: 1700000000
    });
    expect(parsed).toEqual({
      id: ID_2,
      pubkey: PK_B,
      content: 'Toast the cumin seeds dry for 45 seconds.',
      comment: 'Game changer for flavor!',
      context: 'Before adding oil, toast the cumin seeds dry for 45 seconds.',
      addressTag: `30023:${PK_A}:spicy-dal`,
      eventId: ID_1,
      sourceUrl: 'https://zap.cooking/recipe/spicy-dal',
      authorPubkey: PK_A,
      createdAt: 1700000000
    });
  });
});

describe('NIP-68 Picture Events (kind:20) & Media-Only filter', () => {
  it('parses imeta tags with url, dim, mime, alt, and blurhash', () => {
    const img = parseImetaTag([
      'imeta',
      'url https://cdn.example.com/ramen.jpg',
      'm image/jpeg',
      'dim 1600x1200',
      'alt Tonkotsu ramen bowl',
      'blurhash LEHV6nWB2yk8'
    ]);
    expect(img).toEqual({
      url: 'https://cdn.example.com/ramen.jpg',
      mime: 'image/jpeg',
      width: 1600,
      height: 1200,
      alt: 'Tonkotsu ramen bowl',
      blurhash: 'LEHV6nWB2yk8'
    });
  });

  it('parses kind:20 events and detects media-bearing notes', () => {
    const pic = parseNip68PictureEvent({
      content: 'Fresh sourdough crumb shot!',
      tags: [
        ['title', 'Country Loaf'],
        ['imeta', 'url https://cdn.example.com/loaf.webp', 'alt Crumb shot'],
        ['t', 'Sourdough'],
        ['t', 'sourdough']
      ]
    });
    expect(pic.title).toBe('Country Loaf');
    expect(pic.images).toHaveLength(1);
    expect(pic.hashtags).toEqual(['sourdough']);

    expect(eventHasMedia({ kind: 20, content: '', tags: [] })).toBe(true);
    expect(
      eventHasMedia({ kind: 1, content: 'Look at https://img.com/cake.png', tags: [] })
    ).toBe(true);
    expect(eventHasMedia({ kind: 1, content: 'Just text today', tags: [] })).toBe(false);
  });
});

describe('NIP-51 Pinned Notes (kind:10001) & Bookmark Folders (kind:30003)', () => {
  it('parses and builds deduplicated pinned note IDs', () => {
    const ids = parsePinnedNoteIds([
      ['e', ID_1],
      ['e', ID_1.toUpperCase()],
      ['e', 'invalid'],
      ['e', ID_2]
    ]);
    expect(ids).toEqual([ID_1, ID_2]);
    expect(buildPinnedNoteTags([ID_1, ID_2, ID_1])).toEqual([
      ['e', ID_1],
      ['e', ID_2]
    ]);
  });

  it('round-trips NIP-51 kind:30003 bookmark folder tags', () => {
    const tags = buildBookmarkFolderTags({
      id: 'weeknight-dinners',
      title: 'Weeknight Dinners',
      description: 'Fast 30-min meals',
      eventIds: [ID_1, ID_1],
      addressTags: [`30023:${PK_A}:tacos`]
    });
    const parsed = parseBookmarkFolderEvent({ tags, created_at: 1700000100 });
    expect(parsed).toEqual({
      id: 'weeknight-dinners',
      title: 'Weeknight Dinners',
      description: 'Fast 30-min meals',
      eventIds: [ID_1],
      addressTags: [`30023:${PK_A}:tacos`],
      updatedAt: 1700000100
    });
  });
});

describe('NIP-05 identifier parsing & npub normalization', () => {
  it('parses and formats NIP-05 identifiers', () => {
    expect(parseNip05Identifier('_@zap.cooking')).toEqual({
      name: '_',
      domain: 'zap.cooking',
      normalized: '_@zap.cooking'
    });
    expect(formatNip05Display('_@zap.cooking')).toBe('zap.cooking');
    expect(formatNip05Display('Chef@Zap.Cooking')).toBe('chef@zap.cooking');
    expect(parseNip05Identifier('not valid')).toBeNull();
  });

  it('normalizes npub, nprofile, and hex pubkeys for Read-Only login', () => {
    const npub = nip19.npubEncode(PK_A);
    const nprofile = nip19.nprofileEncode({ pubkey: PK_B, relays: ['wss://nos.lol'] });
    expect(normalizeNpubToHex(npub)).toBe(PK_A);
    expect(normalizeNpubToHex(nprofile)).toBe(PK_B);
    expect(normalizeNpubToHex(PK_C.toUpperCase())).toBe(PK_C);
    expect(normalizeNpubToHex('nsec1invalid')).toBeNull();
  });
});
