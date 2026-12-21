import { readFileSync } from 'node:fs';
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output
} from 'mediabunny';
import { describe, expect, it, vi } from 'vitest';
import { UncleanableVideo, cleanMp4 } from '$lib/video/cleanMp4';
import { joinShots } from './joinShots';
import { prepareVideo } from './upload';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/mediaUpload', () => ({}));
vi.mock('$lib/blossomUpload', () => ({}));

const plain = new Blob([new Uint8Array(readFileSync('src/lib/video/fixtures/plain.mp4'))]);
const open = (blob: Blob) => new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });

/** AAC-LC, 48 kHz, stereo, and one frame of silence in it. */
const AAC = { codec: 'mp4a.40.2', sampleRate: 48_000, numberOfChannels: 2 };
const SILENCE = Uint8Array.of(0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c);
const FRAME = 1024 / 48_000;

/** As a phone's recorder writes it: fragmented, the picture starting `late`. */
async function shot(late = 0): Promise<Blob> {
  const video = (await open(plain).getPrimaryVideoTrack())!;
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target });
  const picture = new EncodedVideoPacketSource(video.codec!);
  const sound = new EncodedAudioPacketSource('aac');
  output.addVideoTrack(picture);
  output.addAudioTrack(sound);
  await output.start();
  const decoderConfig = (await video.getDecoderConfig())!;
  for await (const p of new EncodedPacketSink(video).packets())
    await picture.add(p.clone({ timestamp: p.timestamp + late }), { decoderConfig });
  const end = late + (await video.computeDuration());
  for (let i = 0; i * FRAME < end; i++)
    await sound.add(new EncodedPacket(SILENCE, 'key', i * FRAME, FRAME), {
      decoderConfig: { ...AAC, description: Uint8Array.of(0x11, 0x90) }
    });
  await output.finalize();
  return new Blob([target.buffer!], { type: 'video/mp4' });
}
async function packets(blob: Blob, kind: 'Video' | 'Audio') {
  const track = (await open(blob)[`getPrimary${kind}Track`]())!;
  const found: { at: number; bytes: string }[] = [];
  for await (const p of new EncodedPacketSink(track).packets())
    found.push({ at: p.timestamp, bytes: String(p.data) });
  return found;
}

describe('joining recorded shots', () => {
  it('a recording on its own is refused, as any fragmented video is', async () => {
    const raw = await shot();
    expect(() => cleanMp4(new Uint8Array(1).buffer)).toThrow(UncleanableVideo);
    const bytes = await raw.arrayBuffer();
    expect(() => cleanMp4(bytes)).toThrow(UncleanableVideo);
    const file = new File([raw], 'a.mp4', { type: 'video/mp4' });
    await expect(prepareVideo(file)).rejects.toMatchObject({ problem: 'location' });
  });

  it('makes one ordinary MP4 that the location check takes as it is', async () => {
    const shots = [await shot(), await shot(0.04), await shot()];
    const joined = await joinShots(shots);
    const { duration, dim } = cleanMp4(await joined.arrayBuffer());
    const lengths = await Promise.all(shots.map((s) => open(s).computeDuration()));
    expect(duration).toBeCloseTo(
      lengths.reduce((a, b) => a + b),
      1
    );
    expect(dim).toEqual(cleanMp4(await plain.arrayBuffer()).dim);
  });

  it('keeps every frame as recorded, in order, with sound and picture in step', async () => {
    const shots = [await shot(), await shot(0.04)];
    const joined = await joinShots(shots);
    const starts = [0, await open(shots[0]).computeDuration()];
    for (const kind of ['Video', 'Audio'] as const) {
      const want = (
        await Promise.all(
          shots.map(async (s, i) =>
            (await packets(s, kind)).map((p) => ({ ...p, at: p.at + starts[i] }))
          )
        )
      ).flat();
      const got = await packets(joined, kind);
      expect(got.map((p) => p.bytes)).toEqual(want.map((p) => p.bytes));
      got.forEach((p, i) => expect(Math.abs(p.at - want[i].at)).toBeLessThan(0.03));
    }
  });

  it('says so when there is nothing to show', async () => {
    await expect(joinShots([])).rejects.toThrow('no picture');
  });
});
