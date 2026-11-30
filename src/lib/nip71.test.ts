import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nip19 } from 'nostr-tools';
import {
  KIND_VIDEO,
  KIND_VIDEO_SHORT,
  KIND_ADDRESSABLE_VIDEO,
  KIND_ADDRESSABLE_SHORT,
  isVideoKind,
  isAddressableVideoKind,
  coordinateOf,
  coordinateStringOf,
  dTagOf,
  parseVideoEvent,
  formatVideoDuration,
  videoRelayLadder,
  isForbiddenVideoRelay,
  DIVINE_VIDEO_RELAY
} from '$lib/nip71';
import { addressPath, parseNip19Input } from '$lib/nip19Input';
import { parseCoordinate, formatCoordinate } from '$lib/coordinate';
import { stripQuotedNoteReferences } from '$lib/feed/noteContent';
import { getQuotedNote } from '$lib/freshFeed/posts';

const FIXTURE_DIR = join(__dirname, '..', 'test', 'fixtures', 'nip71');

/** The benchmark events, verbatim as relayed (temp/nip71-fixtures). */
const eventA = JSON.parse(readFileSync(join(FIXTURE_DIR, 'eventA.json'), 'utf8'));
const eventB = JSON.parse(readFileSync(join(FIXTURE_DIR, 'eventB.json'), 'utf8'));
const naddrA = readFileSync(join(FIXTURE_DIR, 'naddrA.txt'), 'utf8').trim();
const neventB = readFileSync(join(FIXTURE_DIR, 'neventB.txt'), 'utf8').trim();

const A_PUBKEY = 'df478568479de26b4a83c1bdc4dbab61b5cc82e1a312e2b28bc815a12a951e67';
const A_D = '08957a8e6d528a35e10eb52e35dd308cd5875761749a924324dd5587cefc1db6';
const A_URL = `https://media.divine.video/${A_D}`;
const A_POSTER =
  'https://media.divine.video/d2a649a961509cdff4cf807b770f79c452199ba0ce05c0a17cb0bdc37da2fe4e';

describe('NIP-71 kinds', () => {
  it('recognizes the four video kinds and the addressable pair', () => {
    for (const kind of [
      KIND_VIDEO,
      KIND_VIDEO_SHORT,
      KIND_ADDRESSABLE_VIDEO,
      KIND_ADDRESSABLE_SHORT
    ]) {
      expect(isVideoKind(kind)).toBe(true);
    }
    expect(isVideoKind(1)).toBe(false);
    expect(isVideoKind(30023)).toBe(false);
    expect(isAddressableVideoKind(KIND_ADDRESSABLE_VIDEO)).toBe(true);
    expect(isAddressableVideoKind(KIND_ADDRESSABLE_SHORT)).toBe(true);
    expect(isAddressableVideoKind(KIND_VIDEO)).toBe(false);
  });
});

describe('parseVideoEvent on the diVine benchmark (event A)', () => {
  const meta = parseVideoEvent(eventA)!;

  it('parses the benchmark at all', () => {
    expect(meta).not.toBeNull();
  });

  it('takes the display text from the title tag, not the empty content', () => {
    expect(eventA.content).toBe('');
    expect(meta?.title).toBe('Cheesy Ground Beef Pie');
    expect(meta?.alt).toBe('Cheesy Ground Beef Pie');
  });

  it('reads the poster from the imeta image entry', () => {
    expect(meta?.poster).toBe(A_POSTER);
    expect(meta?.dim).toEqual({ w: 1080, h: 1920 });
    expect(meta?.blurhash).toBeTypeOf('string');
  });

  it('keeps the mp4 as the primary variant', () => {
    expect(meta?.primary.url).toBe(A_URL);
    expect(meta?.primary.mime).toBe('video/mp4');
    expect(meta?.primary.isHLS).toBe(false);
  });

  it('prefers a plain-video imeta over HLS and unknown mimes', () => {
    const withVariants = {
      ...eventA,
      tags: [
        ['d', A_D],
        ['imeta', `url https://cdn.example/hls.m3u8`, 'm application/x-mpegURL', `x ${A_D}`],
        ['imeta', `url ${A_URL}`, 'm video/mp4', 'image ' + A_POSTER, 'dim 1080x1920'],
        ['imeta', 'url https://cdn.example/mystery', `x ${A_D}`],
        ...eventA.tags.filter((t: string[]) => t[0] !== 'imeta')
      ]
    };
    const ranked = parseVideoEvent(withVariants);
    expect(ranked?.primary.url).toBe(A_URL);
    expect(ranked?.variants.map((v) => v.url)).toEqual([
      A_URL,
      'https://cdn.example/hls.m3u8',
      'https://cdn.example/mystery'
    ]);
  });

  it('trails an imeta fallback after its own url', () => {
    const withFallback = {
      ...eventA,
      tags: [
        ['d', A_D],
        ['imeta', `url ${A_URL}`, 'm video/mp4', 'fallback https://mirror.example/v.mp4'],
        ...eventA.tags.filter((t: string[]) => t[0] !== 'imeta')
      ]
    };
    const meta2 = parseVideoEvent(withFallback);
    expect(meta2?.variants.map((v) => v.url)).toEqual([A_URL, 'https://mirror.example/v.mp4']);
  });

  it('reads duration from the top-level tag (6s) and falls back to imeta', () => {
    expect(meta?.duration).toBe(6);
    const imetaOnly = {
      ...eventA,
      tags: eventA.tags.filter((t: string[]) => t[0] !== 'duration')
    };
    expect(parseVideoEvent(imetaOnly)?.duration).toBeUndefined();
    const withImetaDuration = {
      ...eventA,
      tags: [
        ['d', A_D],
        ['imeta', `url ${A_URL}`, 'm video/mp4', 'duration 12'],
        ...eventA.tags.filter((t: string[]) => t[0] !== 'duration' && t[0] !== 'imeta')
      ]
    };
    expect(parseVideoEvent(withImetaDuration)?.duration).toBe(12);
  });

  it('marks the benchmark a short: kind 34236 and dim taller than wide', () => {
    expect(meta?.isShort).toBe(true);
    const landscape = {
      ...eventA,
      kind: KIND_ADDRESSABLE_VIDEO,
      tags: eventA.tags.map((t: string[]) =>
        t[0] === 'imeta' ? t.map((s) => (s.startsWith('dim ') ? 'dim 1920x1080' : s)) : t
      )
    };
    expect(parseVideoEvent(landscape)?.isShort).toBe(false);
    const portraitByDim = {
      ...eventA,
      kind: KIND_VIDEO,
      tags: eventA.tags.map((t: string[]) =>
        t[0] === 'imeta' ? t.map((s) => (s.startsWith('dim ') ? 'dim 1080x1920' : s)) : t
      )
    };
    expect(parseVideoEvent(portraitByDim)?.isShort).toBe(true);
  });

  it('carries hashtags and published_at', () => {
    expect(meta?.hashtags).toEqual(['foodstr']);
    expect(meta?.publishedAt).toBe(1795918029);
  });

  it('returns null for non-video kinds and events without imeta', () => {
    expect(parseVideoEvent({ ...eventA, kind: 1 })).toBeNull();
    expect(
      parseVideoEvent({ kind: KIND_ADDRESSABLE_SHORT, tags: [['d', 'x']], content: '' })
    ).toBeNull();
  });
});

describe('coordinates', () => {
  it('derives the benchmark coordinate from the event', () => {
    expect(dTagOf(eventA.tags)).toBe(A_D);
    expect(coordinateOf(eventA)).toEqual({ kind: 34236, pubkey: A_PUBKEY, identifier: A_D });
    expect(coordinateStringOf(eventA)).toBe(`34236:${A_PUBKEY}:${A_D}`);
    // Regular 21/22 posts have no d tag — no coordinate.
    expect(coordinateOf({ kind: KIND_VIDEO, pubkey: A_PUBKEY, tags: [] })).toBeNull();
  });

  it('parses the q-tag coordinate from benchmark B', () => {
    const q = eventB.tags.find((t: string[]) => t[0] === 'q');
    const coordinate = parseCoordinate(q?.[1]);
    expect(coordinate).toEqual({ kind: 34236, pubkey: A_PUBKEY, identifier: A_D });
    expect(formatCoordinate(coordinate!)).toBe(q?.[1]);
  });
});

describe('benchmark identifiers decode', () => {
  it('naddrA decodes to the video coordinate', () => {
    // nostr-tools' decode() union doesn't carry the naddr shape here, so
    // the test states the expected shape directly.
    const decoded = nip19.decode(naddrA) as {
      type: string;
      data: { kind: number; pubkey: string; identifier: string };
    };
    expect(decoded.type).toBe('naddr');
    expect(decoded.data.kind).toBe(34236);
    expect(decoded.data.pubkey).toBe(A_PUBKEY);
    expect(decoded.data.identifier).toBe(A_D);
  });

  it('neventB decodes to the quote note id', () => {
    const decoded = nip19.decode(neventB) as { type: string; data: { id: string } };
    expect(decoded.type).toBe('nevent');
    expect(decoded.data.id).toBe(eventB.id);
  });

  it('a pasted video naddr resolves to the note page, not /recipe/', () => {
    const target = parseNip19Input(naddrA);
    expect(target?.kind).toBe('address');
    expect(target?.path).toBe(`/${naddrA}`);
    expect(target?.path.startsWith('/recipe/')).toBe(false);
  });
});

describe('addressPath routing for video kinds', () => {
  it('sends every video kind to the generic note page', () => {
    for (const kind of [
      KIND_VIDEO,
      KIND_VIDEO_SHORT,
      KIND_ADDRESSABLE_VIDEO,
      KIND_ADDRESSABLE_SHORT
    ]) {
      expect(addressPath(kind, naddrA)).toBe(`/${naddrA}`);
    }
  });

  it('leaves the non-video table alone', () => {
    expect(addressPath(30311, 'x')).toBe('/live/x');
    expect(addressPath(30004, 'x')).toBe('/pack/x');
    expect(addressPath(30001, 'x')).toBe('/my-kitchen/x');
    expect(addressPath(30023, 'x')).toBe('/recipe/x');
  });
});

describe('getQuotedNote on benchmark B (the coordinate quote)', () => {
  it('reads the q tag as an addressable-video coordinate', () => {
    const quoted = getQuotedNote(eventB);
    expect(quoted?.address).toEqual({ kind: 34236, pubkey: A_PUBKEY, identifier: A_D });
    expect(quoted?.id).toBeUndefined();
    expect(quoted?.relayHint).toBe('wss://nostr.bitcoiner.social/');
  });

  it('still returns an event id for a plain q tag and content scans', () => {
    const id = 'cd'.repeat(32);
    expect(getQuotedNote({ tags: [['q', id, 'wss://relay-a']], content: '' })).toEqual({
      id,
      relayHint: 'wss://relay-a'
    });
    expect(getQuotedNote({ tags: [], content: 'no quote' })).toBeNull();
  });

  it('falls through to the content scan for a non-video coordinate (recipes)', () => {
    const noteId = 'ab'.repeat(32);
    const recipeCoordinate = `30023:${A_PUBKEY}:my-recipe`;
    const content = `see nostr:${nip19.noteEncode(noteId)}`;
    expect(getQuotedNote({ tags: [['q', recipeCoordinate]], content })).toEqual({ id: noteId });
  });

  it('strips the inline naddr reference so the quote slot owns the video card', () => {
    expect(stripQuotedNoteReferences(eventB.content)).toBe('#foodstr');
  });
});

describe('the relay ladder', () => {
  const POOL = [
    'wss://nos.lol',
    'wss://purplepag.es',
    'wss://relay.primal.net',
    'wss://nostr.wine'
  ];
  const HINTS = ['wss://nostr.bitcoiner.social/'];

  it('puts naddr hints first, then the app pool', () => {
    expect(videoRelayLadder({ hints: HINTS, poolUrls: POOL })).toEqual([
      'wss://nostr.bitcoiner.social',
      ...POOL
    ]);
  });

  it('never includes damus or nostr.band, whatever the hints say', () => {
    const ladder = videoRelayLadder({
      hints: ['wss://relay.damus.io', 'wss://relay.nostr.band', ...HINTS],
      poolUrls: ['wss://nostr.band.api', ...POOL]
    });
    expect(ladder.some(isForbiddenVideoRelay)).toBe(false);
    expect(ladder[0]).toBe('wss://nostr.bitcoiner.social');
  });

  it('adds diVine relay on retry, addressable kinds only', () => {
    const addressable = videoRelayLadder({
      hints: HINTS,
      poolUrls: POOL,
      retry: true,
      addressable: true
    });
    expect(addressable).toContain(DIVINE_VIDEO_RELAY);
    expect(addressable.slice(0, 5)).toEqual(['wss://nostr.bitcoiner.social', ...POOL]);
    const regular = videoRelayLadder({
      hints: HINTS,
      poolUrls: POOL,
      retry: true,
      addressable: false
    });
    expect(regular).not.toContain(DIVINE_VIDEO_RELAY);
    const noRetry = videoRelayLadder({ hints: HINTS, poolUrls: POOL, addressable: true });
    expect(noRetry).not.toContain(DIVINE_VIDEO_RELAY);
  });

  it('caps the fan-out and drops non-wss entries', () => {
    const many = Array.from({ length: 30 }, (_, i) => `wss://relay${i}.example`);
    expect(videoRelayLadder({ hints: many, poolUrls: [] })).toHaveLength(8);
    expect(videoRelayLadder({ hints: many, poolUrls: [], retry: true })).toHaveLength(12);
    expect(videoRelayLadder({ hints: ['http://nope', null, undefined], poolUrls: [] })).toEqual([]);
  });
});

describe('duration formatting', () => {
  it('formats m:ss', () => {
    expect(formatVideoDuration(6)).toBe('0:06');
    expect(formatVideoDuration(75)).toBe('1:15');
    expect(formatVideoDuration(600)).toBe('10:00');
  });
});
