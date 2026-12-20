import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UncleanableVideo, cleanMp4, looksLikeMp4 } from './cleanMp4';

/**
 * Made with AVAssetWriter, one second each. gps-track.mov has a made-up
 * location (40.6892, -74.0445) in its metadata and in a timed metadata track,
 * the way an iPhone writes it, and is turned a quarter. plain.mp4 has none.
 */
const read = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const mov = read('gps-track.mov');
const mp4 = read('plain.mp4');

const buffer = (b: Uint8Array) => new Uint8Array(b).buffer as ArrayBuffer;
const clean = (b: Uint8Array) => cleanMp4(buffer(b)).bytes;
const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const latin = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, body: number[]) => [...u32(8 + body.length), ...latin(type), ...body];

/** Add boxes to the end of `moov` (last in the file, so no offset changes). */
function inMovie(source: Uint8Array, extra: number[]): Uint8Array {
  const at = text(source).lastIndexOf('moov') - 4;
  const size = new DataView(buffer(source)).getUint32(at);
  expect(at + size).toBe(source.length);
  const out = new Uint8Array([...source, ...extra]);
  new DataView(out.buffer).setUint32(at, size + extra.length);
  return out;
}
const handlers = (b: Uint8Array) =>
  [...text(b).matchAll(/hdlr.{8}(vide|soun|meta)/gs)].map((m) => m[1]);
/** The encoded picture: what `mdat` holds for the video track. */
const firstDifference = (a: Uint8Array, b: Uint8Array) => a.findIndex((x, i) => x !== b[i]);

describe('cleaning a MOV with a location track', () => {
  const out = cleanMp4(buffer(mov));
  it('the original does have the location', () => {
    expect(text(mov)).toContain('+40.6892-074.0445');
    expect(handlers(mov)).toContain('meta');
  });
  it('takes it out everywhere, and the track with it', () => {
    expect(text(out.bytes)).not.toMatch(/40\.6892|074\.0445|ISO6709|quicktime\.location/);
    expect(handlers(out.bytes)).toEqual(['vide']);
  });
  it('keeps the file the same size, and the original untouched', () => {
    expect(out.bytes.length).toBe(mov.length);
    expect(text(mov)).toContain('+40.6892-074.0445');
  });
  it('reads the length and the size as shown, turned', () => {
    expect(out.duration).toBeCloseTo(1, 1);
    expect(out.dim).toEqual({ w: 96, h: 64 });
  });
  it('cleaning it again changes nothing', () => {
    expect(clean(out.bytes)).toEqual(out.bytes);
  });
});

describe('cleaning an MP4', () => {
  it('leaves the picture data alone', () => {
    const out = cleanMp4(buffer(mp4));
    const at = text(mp4).indexOf('mdat') + 4;
    const size = new DataView(buffer(mp4)).getUint32(at - 8) - 8;
    expect(firstDifference(mp4.slice(at, at + size), out.bytes.slice(at, at + size))).toBe(-1);
    expect(out.dim).toEqual({ w: 64, h: 96 });
  });
  const place = latin('+40.6892-074.0445/');
  for (const [name, extra] of [
    ['Android ©xyz', box('udta', box('\u00a9xyz', [0, 18, 0x15, 0xc7, ...place]))],
    ['3GPP loci', box('udta', box('loci', [0, 0, 0, 0, ...latin('home'), 0, ...place]))],
    [
      'XMP in a uuid box',
      box('uuid', [...Array(16).fill(7), ...latin('<exif:GPSLatitude>40,41N')])
    ],
    ['leftovers in free space', box('free', place)]
  ] as [string, number[]][]) {
    it(`removes ${name}`, () => {
      const dirty = inMovie(mp4, extra);
      const out = clean(dirty);
      expect(out.length).toBe(dirty.length);
      expect(text(out)).not.toMatch(/40\.6892|GPSLatitude|loci|\u00a9xyz|40,41N|home/);
    });
  }
  it('removes boxes it does not know at the top level', () => {
    const out = clean(new Uint8Array([...mp4, ...box('gps0', place)]));
    expect(text(out)).not.toContain('40.6892');
  });
  it('empties media data that no track uses', () => {
    const out = clean(new Uint8Array([...mp4, ...box('mdat', place)]));
    expect(text(out)).not.toContain('40.6892');
  });
});

const refused = (b: Uint8Array) => expect(() => clean(b)).toThrow(UncleanableVideo);

describe('boxes it does not know', () => {
  const place = latin('+40.6892-074.0445/');
  /** plain.mp4 with a box added inside the first box at this path. */
  function inside(path: string[], extra: number[]): Uint8Array {
    const out = new Uint8Array([...mp4, ...extra]);
    const view = new DataView(out.buffer);
    let at = 0;
    let end = mp4.length;
    const open: number[] = [];
    for (const type of path) {
      // A size of 1 means the real one follows the type.
      while (text(out.slice(at + 4, at + 8)) !== type)
        at += view.getUint32(at) === 1 ? view.getUint32(at + 12) : view.getUint32(at);
      open.push(at);
      end = at + view.getUint32(at);
      at += 8;
    }
    out.copyWithin(end + extra.length, end, mp4.length);
    out.set(extra, end);
    for (const box of open) view.setUint32(box, view.getUint32(box) + extra.length);
    return out;
  }
  const paths = ['moov', 'moov trak', 'moov trak mdia', 'moov trak mdia minf'];
  for (const path of [...paths, 'moov trak mdia minf stbl', 'moov trak mdia minf dinf'])
    for (const type of ['gps ', 'udta', 'wide'])
      it(`removes ${type.trim()} from ${path}`, () => {
        const dirty = inside(path.split(' '), box(type, place));
        const out = clean(dirty);
        expect(text(dirty)).toContain('40.6892');
        expect(text(out)).not.toContain('40.6892');
        expect(out.length).toBe(dirty.length);
      });
  it('removes what is in a top-level wide box', () => {
    expect(text(clean(new Uint8Array([...mp4, ...box('wide', place)])))).not.toContain('40.6892');
  });
  it('removes a track link that lists anything but tracks', () => {
    const link = (body: number[]) => inside(['moov', 'trak'], box('tref', box('gps ', body)));
    expect(text(clean(link([...place, 0, 0])))).not.toContain('40.6892');
    expect(text(clean(link(u32(1))))).toContain('gps ');
  });
  it('refuses coordinates in a box that has to stay', () => {
    const out = new Uint8Array(mp4);
    // The picture's description: players need it, so it isn't taken apart.
    out.set(place, text(out).indexOf('stsd') + 24);
    refused(out);
  });
});

describe('sound whose samples are all one size', () => {
  const zeros = (n: number) => Array(n).fill(0);
  const u16 = (n: number) => [n >>> 8, n & 255];
  const place = latin('+40.6892-074.0445/');
  const sound = Array.from({ length: 48 }, (_, i) => i + 1);
  interface Sound {
    type?: string;
    /** What the size table says. */
    size: number;
    count: number;
    version?: number;
    channels?: number;
    more?: number[];
  }
  /** plain.mp4 with a sound track, its 48 bytes followed by a location. */
  function withSound(s: Sound): Uint8Array {
    const moov = text(mp4).lastIndexOf('moov') - 4;
    const description = box(s.type ?? 'sowt', [
      ...[...zeros(6), ...u16(1), ...u16(s.version ?? 0), ...zeros(6)],
      ...[...u16(s.channels ?? 2), ...u16(16), ...zeros(4), ...u16(48000), 0, 0],
      ...(s.more ?? [])
    ]);
    const one = (type: string, ...body: number[]) =>
      box(type, [...zeros(4), ...u32(1), ...body.flatMap(u32)]);
    const tables = [
      ...box('stsd', [...zeros(4), ...u32(1), ...description]),
      ...one('stts', s.count, 1),
      ...one('stsc', 1, s.count, 1),
      ...box('stsz', [...zeros(4), ...u32(s.size), ...u32(s.count)]),
      ...one('stco', moov + 8)
    ];
    const track = box('trak', [
      ...box('tkhd', [0, 0, 0, 7, ...zeros(8), ...u32(9), ...zeros(68)]),
      ...box('mdia', [
        ...box('mdhd', [...zeros(12), ...u32(48000), ...u32(s.count), ...zeros(4)]),
        ...box('hdlr', [...zeros(8), ...latin('soun'), ...zeros(13)]),
        ...box('minf', box('stbl', tables))
      ])
    ]);
    const media = box('mdat', [...sound, ...place]);
    return inMovie(new Uint8Array([...mp4.slice(0, moov), ...media, ...mp4.slice(moov)]), track);
  }
  const v1 = (perPacket: number, perFrame: number) => [perPacket, 2, perFrame, 2].flatMap(u32);
  const v2 = (bytes: number) => [...zeros(28), ...u32(bytes), ...u32(1)];
  for (const [name, s] of [
    ['real sizes', { size: 4, count: 12 }],
    ['size 1 standing for a whole frame', { size: 1, count: 12 }],
    ['bytes as samples', { type: 'alaw', channels: 1, size: 1, count: 48 }],
    ['a version 1 description', { size: 1, count: 12, version: 1, more: v1(1, 4) }],
    [
      'packets of compressed sound',
      { type: 'ima4', size: 1, count: 128, version: 1, more: v1(64, 24) }
    ],
    ['a version 2 description', { type: 'lpcm', size: 4, count: 12, version: 2, more: v2(4) }],
    ['a type only the size table explains', { type: 'ipcm', size: 4, count: 12 }]
  ] as [string, Sound][])
    it(`clears what is after it, and keeps all of it: ${name}`, () => {
      const dirty = withSound(s);
      const out = clean(dirty);
      expect(text(dirty)).toContain('40.6892');
      expect(text(out)).not.toContain('40.6892');
      const at = text(mp4).lastIndexOf('moov') + 4;
      expect([...out.slice(at, at + 48)]).toEqual(sound);
    });
  for (const [name, s] of [
    ['a type we do not know, with size 1', { type: 'abcd', size: 1, count: 48 }],
    ['sizes that disagree', { size: 3, count: 16 }],
    ['half a packet', { type: 'ima4', size: 1, count: 100, version: 1, more: v1(64, 24) }]
  ] as [string, Sound][])
    it(`refuses ${name}`, () => refused(withSound(s)));
});

describe('what it refuses', () => {
  it('damaged files, wherever they are cut', () => {
    for (const part of [0, 0.1, 0.4, 0.7, 0.95])
      refused(mov.slice(0, Math.floor(mov.length * part)));
    refused(mp4.slice(0, -1));
  });
  it('fragmented files', () => refused(new Uint8Array([...mp4, ...box('moof', [])])));
  it('WebM and other files', () => {
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 0, 0, 0, 0, 0, 0, 0x1f]);
    refused(webm);
    expect(looksLikeMp4(webm)).toBe(false);
    expect(looksLikeMp4(mp4) && looksLikeMp4(mov)).toBe(true);
  });
  it('a location still there after cleaning', () => {
    // Inside the picture data, where nothing can be removed safely.
    const out = new Uint8Array(mp4);
    out.set(latin('$GPGGA'), text(mp4).indexOf('mdat') + 40);
    refused(out);
  });
  it('never an endless or wild read on random damage', () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let i = 0; i < 3000; i++) {
      const b = new Uint8Array(mov);
      for (let n = 0; n < 4; n++) b[random(b.length)] = random(256);
      try {
        expect(text(clean(b))).not.toContain('+40.6892-074.0445');
      } catch (e) {
        expect(e).toBeInstanceOf(UncleanableVideo);
      }
    }
  });
});
