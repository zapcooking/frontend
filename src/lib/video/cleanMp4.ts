/**
 * Take the location (and everything else that isn't picture or sound) out of an
 * MP4 or MOV, without re-encoding.
 *
 * Nothing is moved: what goes is overwritten with zeros and, where it was a
 * box, renamed to `free`, which players skip. So every offset in the file still
 * holds, and length and quality can't change.
 *
 *   removed   `udta`, `meta` and `uuid` boxes at any level (Android `©xyz`,
 *             3GPP `loci`, Apple `com.apple.quicktime.location.*`, XMP)
 *             every track that isn't video or sound, with its samples (GPS is
 *             recorded as timed metadata, sometimes as subtitles)
 *             every box we don't know, at any level
 *             leftover bytes no remaining track uses
 *   refused   anything this can't read in full or can't account for, fragmented
 *             files, and files where the check afterwards still finds a location
 *
 * Not covered: data a camera hides inside the encoded picture or sound itself.
 */
export class UncleanableVideo extends Error {}

export interface CleanVideo {
  bytes: Uint8Array<ArrayBuffer>;
  /** Seconds, from the file's own header; undefined when it doesn't say. */
  duration?: number;
  /** As displayed, with rotation applied. */
  dim?: { w: number; h: number };
}

interface Box {
  type: string;
  start: number;
  /** Where its contents start. */
  body: number;
  end: number;
}
type Range = [start: number, end: number];

const fail = (why: string): never => {
  throw new UncleanableVideo(why);
};

const names = (list: string) => new Set(list.split(' '));
/**
 * What stays, by the box it's in ('' is the file itself). Everything else goes:
 * any box can hold a location, so one we don't know can't be left in.
 */
const KEPT_BOXES: Record<string, Set<string>> = {
  '': names('ftyp moov mdat'),
  moov: names('mvhd iods trak'),
  trak: names('tkhd tapt edts tref mdia'),
  tapt: names('clef prof enof'),
  edts: names('elst'),
  mdia: names('mdhd hdlr elng minf'),
  minf: names('vmhd smhd hdlr dinf stbl'),
  dinf: names('dref'),
  stbl: names(
    'stsd stts ctts cslg stss stps stsz stsc stco co64 sdtp sbgp sgpd csgp subs saiz saio padb stdp'
  )
};
const KEPT_TRACKS = new Set(['vide', 'soun']);

class File4 {
  view: DataView;
  constructor(public bytes: Uint8Array<ArrayBuffer>) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  type(at: number): string {
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }

  u64(at: number): number {
    const n = this.view.getUint32(at) * 2 ** 32 + this.view.getUint32(at + 4);
    return Number.isSafeInteger(n) ? n : fail('size out of range');
  }

  /** The boxes between two offsets, which they must fill exactly. */
  boxes(from: number, to: number): Box[] {
    const found: Box[] = [];
    let at = from;
    while (at < to) {
      // QuickTime ends some lists with four zero bytes.
      if (to - at < 8) {
        if (this.bytes.subarray(at, to).every((b) => b === 0)) break;
        fail('cut short');
      }
      const type = this.type(at + 4);
      let size = this.view.getUint32(at);
      let body = at + 8;
      if (size === 1) {
        if (to - at < 16) fail('cut short');
        size = this.u64(at + 8);
        body = at + 16;
      } else if (size === 0) size = to - at;
      if (size < body - at || at + size > to) fail(`bad size for ${type}`);
      found.push({ type, start: at, body, end: at + size });
      at += size;
    }
    return found;
  }

  blank(box: Box): void {
    this.bytes.set([0x66, 0x72, 0x65, 0x65], box.start + 4); // "free"
    this.bytes.fill(0, box.body, box.end);
  }

  /** The entries of a table with a version/flags word and a count. */
  table(box: Box | undefined, width: number): { count: number; at: (i: number) => number } {
    if (!box) return fail('missing table');
    if (box.end - box.body < 8) fail('short table');
    const count = this.view.getUint32(box.body + 4);
    if (box.body + 8 + count * width > box.end) fail('short table');
    return { count, at: (i) => box.body + 8 + i * width };
  }
}

const child = (boxes: Box[], type: string) => boxes.find((b) => b.type === type);

interface Track {
  box: Box;
  id: number;
  handler: string;
  samples: Range[];
  dim?: { w: number; h: number };
}

function readTrack(file: File4, box: Box): Track {
  const inTrack = file.boxes(box.body, box.end);
  const tkhd = child(inTrack, 'tkhd') ?? fail('no tkhd');
  const mdia = child(inTrack, 'mdia') ?? fail('no mdia');
  const inMedia = file.boxes(mdia.body, mdia.end);
  const hdlr = child(inMedia, 'hdlr') ?? fail('no hdlr');
  if (hdlr.end - hdlr.body < 12) fail('short hdlr');
  const minf = child(inMedia, 'minf') ?? fail('no minf');
  const stbl = child(file.boxes(minf.body, minf.end), 'stbl') ?? fail('no stbl');
  const tables = file.boxes(stbl.body, stbl.end);

  const long = file.bytes[tkhd.body] === 1;
  if (tkhd.end - tkhd.body < (long ? 96 : 84)) fail('short tkhd');
  const handler = file.type(hdlr.body + 8);
  const track: Track = {
    box,
    id: file.view.getUint32(tkhd.body + (long ? 20 : 12)),
    handler,
    samples: samplesOf(file, tables, handler)
  };
  if (handler === 'vide') {
    const matrix = tkhd.body + (long ? 52 : 40);
    const w = Math.round(file.view.getUint32(matrix + 36) / 65536);
    const h = Math.round(file.view.getUint32(matrix + 40) / 65536);
    const turned = file.view.getInt32(matrix) === 0 && file.view.getInt32(matrix + 4) !== 0;
    if (w && h) track.dim = turned ? { w: h, h: w } : { w, h };
  }
  return track;
}

/** Uncompressed sound, with the bits per channel where the type settles it. */
const PCM: Record<string, number | null> = {
  'raw ': null,
  twos: null,
  sowt: null,
  lpcm: null,
  in24: 24,
  in32: 32,
  fl32: 32,
  fl64: 64,
  ulaw: 8,
  alaw: 8
};

/**
 * The bytes a run of sound samples takes, when the size table gives one size
 * for all. QuickTime often writes 1 there, whatever the real size is, and puts
 * that in the sound's description. Guessing wrong would leave other data in or
 * cut the sound, so if the two don't add up the file is refused.
 */
function soundBytes(file: File4, tables: Box[], same: number) {
  const { view } = file;
  const stsd = child(tables, 'stsd') ?? fail('no stsd');
  const entries = file.boxes(stsd.body + 8, stsd.end);
  return (description: number, count: number): number => {
    const { type, body, end } = entries[description - 1] ?? fail('no such sound description');
    const version = view.getUint16(body + 8);
    const pcm = type in PCM;
    let frames = 1;
    let bytes = 0;
    if (version === 2 && end - body >= 64) {
      bytes = view.getUint32(body + 56);
      frames = view.getUint32(body + 60);
    } else if (version === 1 && end - body >= 44) {
      frames = view.getUint32(body + 28);
      bytes = view.getUint32(body + 36);
    }
    if (pcm && version < 2 && !(frames && bytes)) {
      frames = 1;
      bytes = (view.getUint16(body + 16) * (PCM[type] ?? view.getUint16(body + 18))) / 8;
    }
    const described = frames > 0 && bytes > 0 && Number.isInteger(bytes);
    if (same !== 1 && (!pcm || !described)) return count * same;
    if (!described || (same !== 1 && same * frames !== bytes) || count % frames)
      return fail('sound of unknown size');
    return (count / frames) * bytes;
  };
}

/** Where a track's samples are in the file. */
function samplesOf(file: File4, tables: Box[], handler: string): Range[] {
  const { view } = file;
  const stsz = child(tables, 'stsz') ?? fail('no stsz');
  if (stsz.end - stsz.body < 12) fail('short stsz');
  const same = view.getUint32(stsz.body + 4);
  const count = view.getUint32(stsz.body + 8);
  if (!same && stsz.body + 12 + count * 4 > stsz.end) fail('short stsz');
  const sizeOf = (i: number) => same || view.getUint32(stsz.body + 12 + i * 4);
  const soundOf = handler === 'soun' && same && count ? soundBytes(file, tables, same) : null;

  const co64 = child(tables, 'co64');
  const chunks = file.table(co64 ?? child(tables, 'stco'), co64 ? 8 : 4);
  const runs = file.table(child(tables, 'stsc'), 12);
  const samples: Range[] = [];
  let sample = 0;
  for (let run = 0; run < runs.count; run++) {
    const first = view.getUint32(runs.at(run));
    const perChunk = view.getUint32(runs.at(run) + 4);
    const next = run + 1 < runs.count ? view.getUint32(runs.at(run + 1)) : chunks.count + 1;
    if (!first || next < first || next > chunks.count + 1) fail('bad stsc');
    for (let chunk = first; chunk < next && sample < count; chunk++) {
      const at = chunks.at(chunk - 1);
      const start = co64 ? file.u64(at) : view.getUint32(at);
      let end = start;
      if (soundOf) {
        const here = Math.min(perChunk, count - sample);
        end += soundOf(view.getUint32(runs.at(run) + 8), here);
        sample += here;
      } else for (let n = 0; n < perChunk && sample < count; n++) end += sizeOf(sample++);
      samples.push([start, end]);
    }
  }
  if (sample !== count) fail('samples missing');
  return samples;
}

/** Sorted, with overlaps and neighbours joined. */
function joined(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else if (end > start) out.push([start, end]);
  }
  return out;
}

const within = ([start, end]: Range, boxes: Box[]) =>
  boxes.some((b) => start >= b.body && end <= b.end);

/** What's between `ranges` inside a box. */
function gaps(box: Box, ranges: Range[]): Range[] {
  const out: Range[] = [];
  let at = box.body;
  for (const [start, end] of ranges) {
    if (end <= box.body || start >= box.end) continue;
    if (start > at) out.push([at, start]);
    at = Math.max(at, end);
  }
  if (at < box.end) out.push([at, box.end]);
  return out;
}

const isFree = (box: Box) => box.type === 'free' || box.type === 'skip';

/** Every box, at any level we look into, and whether it may stay. */
function* walk(
  file: File4,
  tracks: Set<number>,
  parent = '',
  boxes = file.boxes(0, file.bytes.length)
): Generator<{ box: Box; keep: boolean }> {
  for (const box of boxes) {
    // In `tref` the type says what the link is for. It may only list tracks.
    const keep =
      parent === 'tref' ? linksOnly(file, box, tracks) : !!KEPT_BOXES[parent]?.has(box.type);
    yield { box, keep };
    if (keep && parent !== 'tref' && (box.type in KEPT_BOXES || box.type === 'tref'))
      yield* walk(file, tracks, box.type, file.boxes(box.body, box.end));
  }
}

function linksOnly(file: File4, link: Box, tracks: Set<number>): boolean {
  if ((link.end - link.body) % 4) return false;
  for (let at = link.body; at < link.end; at += 4)
    if (!tracks.has(file.view.getUint32(at))) return false;
  return true;
}

const isEmpty = (file: File4, [start, end]: Range) => {
  for (let i = start; i < end; i++) if (file.bytes[i]) return false;
  return true;
};

/** Text that only a location would put in a video. Looked for everywhere. */
const LOCATION_TEXT = [
  'com.apple.quicktime.location',
  'GPSLatitude',
  'GPSLongitude',
  'GPSCoordinates',
  '$GPGGA',
  '$GPRMC',
  '$GNGGA',
  '$GNRMC'
];
/** Coordinates as phones write them: +40.6892-074.0445 */
const COORDINATES = /[+-]\d{2,6}\.\d{2,}[+-]\d{3,7}\.\d{2,}/;
/** Too short to look for inside picture data: they turn up by chance. */
const LOCATION_CODES = ['\u00a9xyz', 'loci', 'GPS5', 'GPS9', 'GPSU'];

function contains(bytes: Uint8Array, text: string): boolean {
  const codes = [...text].map((c) => c.charCodeAt(0));
  for (let at = bytes.indexOf(codes[0]); at >= 0; at = bytes.indexOf(codes[0], at + 1)) {
    if (codes.every((code, i) => bytes[at + i] === code)) return true;
  }
  return false;
}

/** Read the cleaned file from scratch and refuse it if anything is left. */
function check(file: File4): void {
  const top = file.boxes(0, file.bytes.length);
  const media = top.filter((b) => b.type === 'mdat');
  const moov = child(top, 'moov') ?? fail('no moov');
  const tracks = file
    .boxes(moov.body, moov.end)
    .filter((b) => b.type === 'trak')
    .map((b) => readTrack(file, b));
  if (tracks.some((t) => !KEPT_TRACKS.has(t.handler))) fail('a data track is still there');
  for (const { box, keep } of walk(file, new Set(tracks.map((t) => t.id)))) {
    if (isFree(box)) {
      if (!isEmpty(file, [box.body, box.end])) fail('free space is not empty');
    } else if (!keep) fail(`${box.type} is still there`);
  }
  const used = joined(tracks.flatMap((t) => t.samples));
  for (const box of media)
    if (!gaps(box, used).every((gap) => isEmpty(file, gap))) fail('media data no track uses');
  for (const text of LOCATION_TEXT) if (contains(file.bytes, text)) fail(`found ${text}`);
  let at = 0;
  for (const box of [...media, { start: file.bytes.length, end: 0 }]) {
    const headers = file.bytes.subarray(at, box.start);
    for (const code of LOCATION_CODES) if (contains(headers, code)) fail(`found ${code}`);
    if (COORDINATES.test(new TextDecoder('latin1').decode(headers))) fail('found coordinates');
    at = box.end;
  }
}

/** Is this an MP4 or MOV at all? (Not whether it's a good one.) */
export function looksLikeMp4(start: Uint8Array): boolean {
  const type = String.fromCharCode(...start.subarray(4, 8));
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(type);
}

/** Clean a copy of the file. Throws UncleanableVideo rather than let one through. */
export function cleanMp4(source: ArrayBuffer): CleanVideo {
  const file = new File4(new Uint8Array(source.slice(0)));
  try {
    const top = file.boxes(0, file.bytes.length);
    if (top.some((b) => b.type === 'moof')) fail('fragmented');
    if (top.filter((b) => b.type === 'moov').length !== 1) fail('needs one moov');
    const moov = child(top, 'moov')!;
    const media = top.filter((b) => b.type === 'mdat');
    const inMovie = file.boxes(moov.body, moov.end);
    const tracks = inMovie.filter((b) => b.type === 'trak').map((b) => readTrack(file, b));
    const kept = tracks.filter((t) => KEPT_TRACKS.has(t.handler));
    const picture = kept.find((t) => t.handler === 'vide') ?? fail('no picture');

    const used = joined(kept.flatMap((t) => t.samples));
    if (!used.every((r) => within(r, media))) fail('samples outside the media data');
    const unwanted = tracks.filter((t) => !kept.includes(t));
    const unwantedSamples = joined(unwanted.flatMap((t) => t.samples));
    if (!unwantedSamples.every((r) => within(r, media))) fail('samples outside the media data');
    for (const [start, end] of unwantedSamples) {
      if (used.some(([s, e]) => start < e && s < end)) fail('tracks share data');
      file.bytes.fill(0, start, end);
    }
    for (const box of media)
      for (const [start, end] of gaps(box, used)) file.bytes.fill(0, start, end);

    const mvhd = child(inMovie, 'mvhd') ?? fail('no mvhd');
    const long = file.bytes[mvhd.body] === 1;
    if (mvhd.end - mvhd.body < (long ? 32 : 20)) fail('short mvhd');
    const scale = file.view.getUint32(mvhd.body + (long ? 20 : 12));
    const units = long ? file.u64(mvhd.body + 24) : file.view.getUint32(mvhd.body + 16);
    const duration = scale && units && units !== 0xffffffff ? units / scale : undefined;

    for (const track of unwanted) file.blank(track.box);
    // Listed first: blanking a box changes what the walk would find inside it.
    for (const { box, keep } of [...walk(file, new Set(kept.map((t) => t.id)))])
      if (!keep) file.blank(box);
    check(file);
    return { bytes: file.bytes, duration, dim: picture.dim };
  } catch (error) {
    if (error instanceof UncleanableVideo) throw error;
    // Reading past the end of a damaged file.
    throw new UncleanableVideo(String(error));
  }
}
