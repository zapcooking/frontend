import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhotoNotCleanError } from '$lib/imageExif';
import {
  cleanComposerMediaFile,
  wrapComposerWithMediaCleaner,
  type ComposerMediaApi
} from './cleanComposerMedia';

// Boot real vendored SidecarCore so we test end-to-end through installComposer.
(globalThis as unknown as { window: unknown }).window = globalThis;
await import('./sidecar-globals');
await import('../vendor/sidecar/composer-core.js');

const SidecarCore = (globalThis as unknown as {
  SidecarCore: {
    installComposer: (deps: Record<string, unknown>) => ComposerMediaApi;
  };
}).SidecarCore;

const readVideo = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../video/fixtures/${name}`, import.meta.url)));
const readPhoto = (name: string, type: string) =>
  new File(
    [new Uint8Array(readFileSync(new URL(`../fixtures/photo/${name}`, import.meta.url)))],
    name,
    { type }
  );

const mov = readVideo('gps-track.mov');
const mp4 = readVideo('plain.mp4');
const VIDEO_LOCATION = /40\.6892|074\.0445|quicktime\.location/;
const PHOTO_LOCATION = /GPSLat|40\.6892|TestCam/;

const bytesOf = async (file: Blob) => Buffer.from(await file.arrayBuffer());
const textOf = async (file: Blob) => (await bytesOf(file)).toString('latin1');

describe('cleanComposerMedia — Monocomposer location & metadata removal', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('strips GPS location and original filename from gps-track.mov before SidecarCore uploads it', async () => {
    const rawMov = new File([new Uint8Array(mov)], 'Home, 12 Elm St.mov', {
      type: 'video/quicktime'
    });
    expect(await textOf(rawMov)).toMatch(VIDEO_LOCATION);

    const sent: { url: string; file: File }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = init.body;
      const file = (body instanceof FormData ? body.get('file') : body) as File;
      sent.push({ url, file });
      return Response.json({ data: [{ url: 'https://nostr.build/clean.mov' }] });
    });

    const rawComposer = SidecarCore.installComposer({
      activePubkey: () => 'aa'.repeat(32),
      call: async (msg: { type: string; event?: Record<string, unknown> }) => {
        if (msg.type === 'SIDECAR_OWNER_SIGN') {
          return { ...(msg.event || {}), id: '11'.repeat(32), pubkey: 'aa'.repeat(32), sig: '22'.repeat(64) };
        }
        return {};
      },
      pool: { querySync: async () => [] },
      poolGet: async () => null,
      NT: {}
    });
    const composer = wrapComposerWithMediaCleaner(rawComposer);

    const url = await composer.uploadMedia(rawMov, 'aa'.repeat(32));
    expect(url).toBe('https://nostr.build/clean.mov');
    expect(sent).toHaveLength(1);
    expect(sent[0].file.name).toBe('video.mov');
    expect(sent[0].file.type).toBe('video/quicktime');
    const uploadedText = await textOf(sent[0].file);
    expect(uploadedText).not.toMatch(VIDEO_LOCATION);
    expect(uploadedText).toContain('mdat');
  });

  it('refuses un-cleanable videos (WebM, fragmented MP4, truncated MOV) without calling upload', async () => {
    const uploadSpy = vi.fn(async () => 'https://should-not-upload.example/v.mp4');
    const composer = wrapComposerWithMediaCleaner({
      prepareMedia: async (f) => f,
      stageMedia: async () => ({}),
      uploadMedia: uploadSpy
    });

    const webm = new File([Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Array(60).fill(0)])], 'clip.webm', {
      type: 'video/webm'
    });
    const fragmented = new File(
      [new Uint8Array([...mp4, 0, 0, 0, 8, ...Buffer.from('moof')])],
      'frag.mp4',
      { type: 'video/mp4' }
    );
    const truncated = new File([mov.slice(0, mov.length - 100)], 'cut.mov', {
      type: 'video/quicktime'
    });

    await expect(composer.uploadMedia(webm, 'aa'.repeat(32))).rejects.toThrow(
      'Videos can be MP4 or MOV. Try another one.'
    );
    await expect(composer.uploadMedia(fragmented, 'aa'.repeat(32))).rejects.toThrow(
      "We couldn't remove location data from this video, so it wasn't uploaded. Try another video."
    );
    await expect(composer.uploadMedia(truncated, 'aa'.repeat(32))).rejects.toThrow(
      "We couldn't remove location data from this video, so it wasn't uploaded. Try another video."
    );
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('strips location from PNG, WebP, GIF, and JPEG photos before staging, preparing, or uploading', async () => {
    const received: File[] = [];
    const composer = wrapComposerWithMediaCleaner({
      prepareMedia: async (f) => {
        received.push(f);
        return f;
      },
      stageMedia: async (f: File, pk: string) => {
        void pk;
        received.push(f);
        return { localId: 'loc-1' };
      },
      uploadMedia: async (f: File, pk: string) => {
        void pk;
        received.push(f);
        return 'https://example.test/clean';
      }
    });

    const cases: [string, string][] = [
      ['gps.jpg', 'image/jpeg'],
      ['gps-moving.png', 'image/png'],
      ['gps-moving.webp', 'image/webp'],
      ['gps-moving.gif', 'image/gif']
    ];

    for (const [name, type] of cases) {
      const dirty = readPhoto(name, type);
      expect(await textOf(dirty)).toMatch(PHOTO_LOCATION);
      await composer.stageMedia(dirty, 'aa'.repeat(32));
      const staged = received.pop()!;
      expect(staged.type).toBe(type);
      expect(await textOf(staged)).not.toMatch(PHOTO_LOCATION);
    }

    // Also verified through prepareMedia and uploadMedia
    await composer.prepareMedia(readPhoto('gps-moving.png', 'image/png'));
    expect(await textOf(received.pop()!)).not.toMatch(PHOTO_LOCATION);
    await composer.uploadMedia(readPhoto('gps-moving.webp', 'image/webp'), 'aa'.repeat(32));
    expect(await textOf(received.pop()!)).not.toMatch(PHOTO_LOCATION);
  });

  it('fails closed on un-cleanable photos (HEIC without decoder, corrupt JPEG) without uploading', async () => {
    const stageSpy = vi.fn(async () => ({}));
    const uploadSpy = vi.fn(async () => 'https://should-not-upload.example/p.jpg');
    const composer = wrapComposerWithMediaCleaner({
      prepareMedia: async (f) => f,
      stageMedia: stageSpy,
      uploadMedia: uploadSpy
    });

    const heic = new File(['\0\0\0\x18ftypheic\0\0\0\0mif1heic GPS'], 'IMG_1.HEIC', {
      type: 'image/heic'
    });
    const emptyPng = new File([], 'empty.png', { type: 'image/png' });

    await expect(composer.stageMedia(heic, 'aa'.repeat(32))).rejects.toThrow(PhotoNotCleanError);
    await expect(composer.uploadMedia(emptyPng, 'aa'.repeat(32))).rejects.toThrow(PhotoNotCleanError);
    expect(stageSpy).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('routes untyped MP4 files to removeVideoLocation and untyped HEIC files to stripImageExif', async () => {
    const untypedMp4 = new File([new Uint8Array(mp4)], 'VID_Lisbon', { type: '' });
    const cleanMp4 = await cleanComposerMediaFile(untypedMp4);
    expect([cleanMp4.name, cleanMp4.type]).toEqual(['video.mp4', 'video/mp4']);

    const untypedHeic = new File(['\0\0\0\x18ftypheic\0\0\0\0mif1heic GPS'], 'IMG_Lisbon', {
      type: ''
    });
    await expect(cleanComposerMediaFile(untypedHeic)).rejects.toThrow(PhotoNotCleanError);
  });
});
