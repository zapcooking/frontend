/**
 * Join recorded shots into one ordinary MP4: H.264 and AAC, in order, with the
 * index at the front. Browser recorders write fragmented MP4 (or WebM), which
 * cleanMp4 refuses, rightly.
 *
 * The picture is copied as recorded, under one header. Sound is copied too when every shot's is
 * AAC of the same kind; otherwise (Opus, another microphone, a shot without
 * sound) it's put on one track and encoded.
 *
 * Imports mediabunny (MPL-2.0, about 150 KB zipped): load this only with the camera.
 */
import {
  ALL_FORMATS,
  AudioBufferSink,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  VideoSampleSink,
  VideoSampleSource
} from 'mediabunny';
import { sameVideoFormat } from './sameVideoFormat';

const SOUND_RATE = 48_000;
const SOUND_BITRATE = 128_000;

const bytesOf = (data?: AllowSharedBufferSource) =>
  !data
    ? ''
    : String(
        ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data)
      );

interface Config {
  codec: string;
  description?: AllowSharedBufferSource;
}
const alike = (configs: (Config | null)[]) =>
  configs.every(
    (c) =>
      c?.codec === configs[0]?.codec && bytesOf(c?.description) === bytesOf(configs[0]?.description)
  );

async function read(blob: Blob) {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  const video = await input.getPrimaryVideoTrack();
  // Too short for a single frame: there's nothing to show.
  if (!video || !(await new EncodedPacketSink(video).getFirstPacket())) return null;
  let audio = await input.getPrimaryAudioTrack();
  if (audio && !(await new EncodedPacketSink(audio).getFirstPacket())) audio = null;
  const from = Math.min(
    await video.getFirstTimestamp(),
    audio ? await audio.getFirstTimestamp() : Infinity
  );
  const to = Math.max(await video.computeDuration(), audio ? await audio.computeDuration() : 0);
  return {
    video,
    audio,
    from,
    seconds: to - from,
    videoConfig: await video.getDecoderConfig(),
    audioConfig: audio && (await audio.getDecoderConfig())
  };
}
type Part = NonNullable<Awaited<ReturnType<typeof read>>> & { at: number };

/** Every shot's sound on one track, at one rate, with silence where there's none. */
async function mix(parts: Part[], seconds: number): Promise<AudioBuffer> {
  const desk = new OfflineAudioContext(2, Math.ceil(seconds * SOUND_RATE), SOUND_RATE);
  for (const { audio, at, from } of parts) {
    if (!audio) continue;
    for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
      const source = desk.createBufferSource();
      source.buffer = buffer;
      source.connect(desk.destination);
      source.start(Math.max(0, at + timestamp - from));
    }
  }
  return desk.startRendering();
}

export async function joinShots(shots: Blob[]): Promise<Blob> {
  const parts: Part[] = [];
  let seconds = 0;
  for (const shot of shots) {
    const part = await read(shot);
    if (!part) continue;
    parts.push({ ...part, at: seconds });
    seconds += part.seconds;
  }
  if (!parts.length) throw new Error('there is no picture in these shots');

  const videoConfig = parts.at(-1)!.videoConfig ?? undefined;
  const copyVideo = parts.every(
    (p) =>
      p.video.codec === 'avc' &&
      sameVideoFormat(p.videoConfig?.description, videoConfig?.description)
  );
  const copyAudio =
    parts.every((p) => p.audio?.codec === 'aac') && alike(parts.map((p) => p.audioConfig));
  const sound = !copyAudio && parts.some((p) => p.audio) ? await mix(parts, seconds) : null;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  // They share a canvas and recorder settings, so a picture that has to be encoded
  // again isn't expected. It's slow, but better than losing it.
  const picture = copyVideo
    ? new EncodedVideoPacketSource('avc')
    : new VideoSampleSource({ codec: 'avc', bitrate: 4_000_000, keyFrameInterval: 1 });
  if (!copyVideo) console.warn('[Bites] The shots differ: encoding the picture again');
  output.addVideoTrack(picture);
  const copied = copyAudio ? new EncodedAudioPacketSource('aac') : null;
  const encoded = sound && new AudioBufferSource({ codec: 'aac', bitrate: SOUND_BITRATE });
  if (copied) output.addAudioTrack(copied);
  else if (encoded) output.addAudioTrack(encoded);
  await output.start();

  const addPicture = async () => {
    for (const { video, at, from } of parts) {
      const shift = at - from;
      if (picture instanceof EncodedVideoPacketSource) {
        const meta = { decoderConfig: videoConfig };
        for await (const packet of new EncodedPacketSink(video).packets())
          await picture.add(packet.clone({ timestamp: packet.timestamp + shift }), meta);
      } else
        for await (const sample of new VideoSampleSink(video).samples()) {
          sample.setTimestamp(sample.timestamp + shift);
          await picture.add(sample);
          sample.close();
        }
    }
    picture.close();
  };
  const addSound = async () => {
    if (copied)
      for (const { audio, audioConfig, at, from } of parts) {
        const meta = { decoderConfig: audioConfig ?? undefined };
        for await (const packet of new EncodedPacketSink(audio!).packets())
          await copied.add(
            packet.clone({ timestamp: Math.max(0, packet.timestamp + at - from) }),
            meta
          );
      }
    else if (encoded && sound) await encoded.add(sound);
    (copied ?? encoded)?.close();
  };
  await Promise.all([addPicture(), addSound()]);
  await output.finalize();
  return new Blob([target.buffer!], { type: 'video/mp4' });
}
