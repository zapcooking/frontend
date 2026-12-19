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

describe('what it refuses', () => {
  const refused = (b: Uint8Array) => expect(() => clean(b)).toThrow(UncleanableVideo);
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
