import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { copyPicture, isMoving, photoType } from './photoPieces';

/**
 * Each has the same made-up location (40.6892, -74.0445) in its camera details,
 * XMP or a comment. All but the GIF are on their side (orientation 6).
 */
const FILES = [
  'gps.jpg',
  'gps.png',
  'gps.webp',
  'gps-moving.gif',
  'gps-moving.png',
  'gps-moving.webp'
];
const read = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/photo/${name}`, import.meta.url)));
const latin = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const LOCATION = /GPSLat|40\.6892|40,41|TestCam|xmpmeta/;
/** 40 degrees, 41 minutes, as camera details store them, either way round. */
const DEGREES = /\0\0\0\x28\0\0\0\x01\0\0\0\x29|\x28\0\0\0\x01\0\0\0\x29\0\0\0/;
/** Camera details with only "orientation 6". */
const TURNED = 'MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06';
const count = (b: Uint8Array, piece: string) => latin(b).split(piece).length - 1;

describe('copying only the picture', () => {
  for (const name of FILES)
    it(name, () => {
      const original = read(name);
      expect(latin(original)).toMatch(LOCATION);
      const clean = copyPicture(original)!;
      expect(latin(clean)).not.toMatch(LOCATION);
      expect(latin(clean)).not.toMatch(DEGREES);
      expect(photoType(clean)).toBe(photoType(original));
      expect(isMoving(clean)).toBe(name.includes('moving'));
      if (!name.endsWith('gif')) expect(count(clean, TURNED)).toBe(1);
      for (const piece of ['ICC_PROFILE', 'iCCP', 'IDAT', 'fcTL', 'ANMF', 'NETSCAPE2.0'])
        expect([piece, count(clean, piece)]).toEqual([piece, count(original, piece)]);
      // A clean file has nothing left to take out.
      expect(copyPicture(clean)).toEqual(clean);
    });

  it('gives up on a file that stops early, except a GIF between frames', () => {
    for (const name of FILES) {
      const whole = read(name);
      for (const part of [0.1, 0.5, 0.75]) {
        const copy = copyPicture(whole.slice(0, whole.length * part));
        if (copy) expect([name, latin(copy).match(LOCATION)]).toEqual(['gps-moving.gif', null]);
      }
    }
  });

  it('never hangs, throws or keeps a location in a damaged file', () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (const name of FILES)
      for (let i = 0; i < 500; i++) {
        const damaged = read(name);
        for (let j = 0; j < 3; j++) damaged[random(Math.min(damaged.length, 600))] = random(256);
        isMoving(damaged);
        const copy = copyPicture(damaged.slice(0, damaged.length - random(3) * random(400)));
        if (copy) expect(latin(copy)).not.toMatch(LOCATION);
      }
  });
});

it('knows HEIC and AVIF, still and moving', () => {
  const file = (brands: string) =>
    new Uint8Array(
      Buffer.from(`\0\0\0${String.fromCharCode(8 + brands.length)}ftyp${brands}`, 'latin1')
    );
  expect(photoType(file('heic\0\0\0\0mif1heic'))).toBe('image/heic');
  expect(photoType(file('avif\0\0\0\0mif1avif'))).toBe('image/avif');
  expect(photoType(file('isom\0\0\0\0isommp42'))).toBe(null);
  expect(isMoving(file('heic\0\0\0\0mif1heic'))).toBe(false);
  expect(isMoving(file('msf1\0\0\0\0hevcmif1'))).toBe(true);
  expect(isMoving(file('avis\0\0\0\0msf1avif'))).toBe(true);
});
