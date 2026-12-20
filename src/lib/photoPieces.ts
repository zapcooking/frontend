/**
 * Copies a JPEG, PNG, WebP or GIF without re-encoding it, keeping only the
 * pieces needed to show the picture: pixels, colour profile, rotation and
 * animation. Camera details, XMP, comments and anything after the end of the
 * picture are left out, and so is any location in them.
 *
 * The iPhone app has the same thing in `PhotoLocationCleaner.swift`.
 */

const text = (b: Uint8Array, at: number, count: number) =>
  String.fromCharCode(...b.subarray(at, at + count));

/** Reading past the end gives undefined, which becomes NaN and fails every check. */
function int(b: Uint8Array, at: number, count: number, little = false): number {
  let value = 0;
  for (let i = 0; i < count; i++) value = value * 256 + b[little ? at + count - 1 - i : at + i];
  return value;
}

function bytes(value: number, count: number, little = false): number[] {
  const out = Array.from({ length: count }, (_, i) => Math.floor(value / 256 ** i) % 256);
  return little ? out : out.reverse();
}

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

function join(parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (b: Uint8Array) => PNG_START.every((v, i) => b[i] === v);
const isGif = (b: Uint8Array) => text(b, 0, 4) === 'GIF8';
const isWebp = (b: Uint8Array) => text(b, 0, 4) === 'RIFF' && text(b, 8, 4) === 'WEBP';

/** What the file is, whatever its name or type says. */
export function photoType(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (isPng(b)) return 'image/png';
  if (isGif(b)) return 'image/gif';
  if (isWebp(b)) return 'image/webp';
  if (text(b, 4, 4) !== 'ftyp') return null;
  const brands = text(b, 8, Math.min(int(b, 0, 4), 256) - 8 || 0);
  if (/avi[fs]/.test(brands)) return 'image/avif';
  return /hei[cxms]|hev[cxms]|mif1|msf1/.test(brands) ? 'image/heic' : null;
}

/** Whether it's meant to move, so redrawing it would freeze it. */
export function isMoving(b: Uint8Array): boolean {
  if (isGif(b)) return true;
  if (isWebp(b)) return text(b, 12, 4) === 'VP8X' && (b[20] & 2) !== 0;
  if (isPng(b)) {
    for (
      let at = 8;
      at + 8 <= b.length && text(b, at + 4, 4) !== 'IDAT';
      at += 12 + int(b, at, 4)
    ) {
      if (text(b, at + 4, 4) === 'acTL') return true;
    }
    return false;
  }
  // HEIC and AVIF list what they hold at the start.
  if (text(b, 4, 4) !== 'ftyp') return false;
  return /msf1|hev[cx]|avis/.test(text(b, 8, Math.min(int(b, 0, 4), 256) - 8 || 0));
}

/** The clean copy, or null if it isn't one of the four or is damaged. */
export function copyPicture(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (b[0] === 0xff && b[1] === 0xd8) return copyJpeg(b);
  if (isPng(b)) return copyPng(b);
  if (isGif(b)) return copyGif(b);
  return isWebp(b) ? copyWebp(b) : null;
}

/** Which way up the photo goes, 1 to 8, from its camera details (`at` the TIFF start). */
function orientationIn(b: Uint8Array, at: number): number {
  const little = b[at] === 0x49;
  const list = at + int(b, at + 4, 4, little);
  const count = int(b, list, 2, little);
  for (let i = 0; i < count && list + 14 + i * 12 <= b.length; i++) {
    const entry = list + 2 + i * 12;
    if (int(b, entry, 2, little) !== 0x0112) continue;
    const value = int(b, entry + 8, 2, little);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** Camera details with nothing in them but which way up the photo goes. */
const rotationOnly = (orientation: number) => [
  ...[0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1],
  ...[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]
];

function copyJpeg(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const intro: Uint8Array[] = [];
  const rest: Uint8Array[] = [];
  let orientation = 1;
  let hasPixels = false;
  let at = 2;
  while (at + 1 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xd9) {
      if (!hasPixels) return null;
      const exif = [...ascii('Exif\0\0'), ...rotationOnly(orientation)];
      const turn = orientation === 1 ? [] : [0xff, 0xe1, ...bytes(exif.length + 2, 2), ...exif];
      return join([[0xff, 0xd8], ...intro, turn, ...rest, [0xff, 0xd9]]);
    }
    const length = int(b, at + 2, 2);
    let end = at + 2 + length;
    if (!(length >= 2 && end <= b.length)) return null;

    let keep = false;
    if ((marker >= 0xc0 && marker <= 0xcf) || (marker >= 0xda && marker <= 0xdd)) keep = true;
    else if (marker === 0xe0) keep = text(b, at + 4, 5) === 'JFIF\0';
    else if (marker === 0xe2) keep = text(b, at + 4, 12) === 'ICC_PROFILE\0';
    else if (marker === 0xee) keep = text(b, at + 4, 5) === 'Adobe';
    else if (marker === 0xe1 && text(b, at + 4, 6) === 'Exif\0\0') {
      orientation = orientationIn(b.subarray(0, end), at + 10);
    } else if (!((marker > 0xe0 && marker <= 0xef) || marker === 0xfe)) return null;

    if (marker === 0xda) {
      // The pixels follow, up to the next marker that isn't part of them.
      while (
        end + 1 < b.length &&
        (b[end] !== 0xff || b[end + 1] === 0 || (b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))
      )
        end++;
      if (end + 1 >= b.length) return null;
      hasPixels = true;
    }
    if (keep) (marker === 0xe0 ? intro : rest).push(b.subarray(at, end));
    at = end;
  }
  return null;
}

const PNG_KEEP = new Set(
  (
    'IHDR PLTE IDAT IEND tRNS cHRM gAMA iCCP sBIT sRGB cICP mDCV cLLI bKGD hIST pHYs sPLT ' +
    'acTL fcTL fdAT'
  ).split(' ')
);

function copyPng(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const parts: ArrayLike<number>[] = [PNG_START];
  let orientation = 1;
  for (let at = 8; at + 12 <= b.length;) {
    const end = at + 12 + int(b, at, 4);
    if (end > b.length) return null;
    const type = text(b, at + 4, 4);
    if (type === 'eXIf') orientation = orientationIn(b.subarray(0, end - 4), at + 8);
    if (type === 'IEND' && orientation !== 1) {
      const chunk = [...ascii('eXIf'), ...rotationOnly(orientation)];
      // Right after the header, before any pixels.
      parts.splice(2, 0, bytes(chunk.length - 4, 4), chunk, bytes(crc32(chunk), 4));
    }
    if (PNG_KEEP.has(type)) parts.push(b.subarray(at, end));
    if (type === 'IEND') return join(parts);
    at = end;
  }
  return null;
}

function copyWebp(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const end = int(b, 4, 4, true) + 8;
  if (end > b.length) return null;
  const found = { orientation: 1 };
  const keep = ['VP8X', 'ICCP', 'ANIM', 'ANMF', 'ALPH', 'VP8 ', 'VP8L'];
  let chunks = webpChunks(b, 12, end, keep, found);
  if (!chunks?.length) return null;
  if (text(chunks, 0, 4) === 'VP8X') {
    chunks[8] &= ~0x0c; // no EXIF, no XMP
    if (found.orientation !== 1) {
      chunks[8] |= 0x08;
      const exif = rotationOnly(found.orientation);
      chunks = join([chunks, ascii('EXIF'), bytes(exif.length, 4, true), exif]);
    }
  }
  return join([ascii('RIFF'), bytes(chunks.length + 4, 4, true), ascii('WEBP'), chunks]);
}

function webpChunks(
  b: Uint8Array,
  start: number,
  end: number,
  keep: string[],
  found: { orientation: number }
): Uint8Array<ArrayBuffer> | null {
  const parts: ArrayLike<number>[] = [];
  let at = start;
  while (at < end) {
    const length = int(b, at + 4, 4, true);
    const next = at + 8 + length;
    if (!(next <= end)) return null;
    const type = text(b, at, 4);
    if (type === 'VP8X' && length < 10) return null;
    if (type === 'EXIF') {
      const prefix = text(b, at + 8, 6) === 'Exif\0\0' ? 6 : 0;
      found.orientation = orientationIn(b.subarray(0, next), at + 8 + prefix);
    } else if (type === 'ANMF' && keep.includes(type)) {
      // A frame: 16 bytes about it, then chunks of its own.
      if (length < 16) return null;
      const inner = webpChunks(b, at + 24, next, ['ALPH', 'VP8 ', 'VP8L'], found);
      if (!inner) return null;
      const size = bytes(16 + inner.length, 4, true);
      parts.push(b.subarray(at, at + 4), size, b.subarray(at + 8, at + 24), inner);
    } else if (keep.includes(type)) {
      parts.push(b.subarray(at, next), length % 2 ? [0] : []);
    }
    at = next + (length % 2);
  }
  return join(parts);
}

function copyGif(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const tableSize = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  /** The end of a run of data blocks, each with its length in front. */
  const blocksEnd = (at: number) => {
    while (at < b.length) {
      if (b[at] === 0) return at + 1;
      at += 1 + b[at];
    }
    return null;
  };
  let at = 13 + tableSize(b[10]);
  if (at >= b.length) return null;
  const parts: ArrayLike<number>[] = [b.subarray(0, at)];
  while (at < b.length && b[at] !== 0x3b) {
    if (b[at] === 0) {
      at++; // Some encoders leave a stray zero between blocks.
      continue;
    }
    const isImage = b[at] === 0x2c;
    if (!isImage && b[at] !== 0x21) return null;
    const end = blocksEnd(isImage ? at + 11 + tableSize(b[at + 9]) : at + 2);
    if (!end) return null;
    const kind = b[at + 1];
    const app = b[at + 2] === 11 ? text(b, at + 3, 11) : '';
    // Timing, text drawn on the picture, looping and colour. Not comments or XMP.
    const isNeeded =
      kind === 0xf9 ||
      kind === 0x01 ||
      (kind === 0xff && ['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'].includes(app));
    if (isImage || isNeeded) parts.push(b.subarray(at, end));
    at = end;
  }
  // Players accept a GIF that stops without its last byte.
  return join([...parts, [0x3b]]);
}

function crc32(b: number[]): number {
  let crc = 0xffffffff;
  for (const byte of b) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}
