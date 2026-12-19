import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isAnimatedWebp,
  resolveStrippableMimeType,
  stripFormDataImages,
  stripImageExif
} from './imageExif';

describe('imageExif', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('resolveStrippableMimeType', () => {
    it('accepts jpeg, png, and webp by MIME type and normalizes image/jpg', () => {
      expect(resolveStrippableMimeType({ type: 'image/jpeg', name: 'photo.jpg' })).toBe(
        'image/jpeg'
      );
      expect(resolveStrippableMimeType({ type: 'image/jpg', name: 'photo.jpg' })).toBe(
        'image/jpeg'
      );
      expect(resolveStrippableMimeType({ type: 'image/png', name: 'shot.png' })).toBe('image/png');
      expect(resolveStrippableMimeType({ type: 'image/webp', name: 'dish.webp' })).toBe(
        'image/webp'
      );
    });

    it('falls back to filename extension when File.type is empty', () => {
      expect(resolveStrippableMimeType({ type: '', name: 'dinner.JPEG' })).toBe('image/jpeg');
      expect(resolveStrippableMimeType({ type: '', name: 'plate.png' })).toBe('image/png');
      expect(resolveStrippableMimeType({ type: '', name: 'clip.mp4' })).toBeNull();
    });

    it('skips animated GIFs, SVGs, AVIFs, and videos', () => {
      expect(resolveStrippableMimeType({ type: 'image/gif', name: 'sizzle.gif' })).toBeNull();
      expect(resolveStrippableMimeType({ type: 'image/svg+xml', name: 'icon.svg' })).toBeNull();
      expect(resolveStrippableMimeType({ type: 'image/avif', name: 'photo.avif' })).toBeNull();
      expect(resolveStrippableMimeType({ type: 'video/mp4', name: 'cook.mp4' })).toBeNull();
    });
  });

  describe('isAnimatedWebp', () => {
    it('detects VP8X animated WebP header flag', async () => {
      const buf = new Uint8Array(24);
      buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
      buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
      buf[20] = 0x02; // Animation bit set

      expect(await isAnimatedWebp(new Blob([buf], { type: 'image/webp' }))).toBe(true);
    });

    it('returns false for static VP8/VP8L WebP', async () => {
      const buf = new Uint8Array(24);
      buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
      buf.set([0x56, 0x50, 0x38, 0x20], 12); // 'VP8 '

      expect(await isAnimatedWebp(new Blob([buf], { type: 'image/webp' }))).toBe(false);
    });
  });

  describe('stripImageExif', () => {
    it('returns original file in non-browser environments without throwing', async () => {
      const original = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe1])], 'gps.jpg', {
        type: 'image/jpeg'
      });

      const result = await stripImageExif(original);
      expect(result).toBe(original);
    });

    it('re-encodes raster images via canvas and avoids double-stripping already clean files', async () => {
      const close = vi.fn();
      const drawImage = vi.fn();
      const createImageBitmapMock = vi.fn().mockResolvedValue({
        width: 800,
        height: 600,
        close
      });

      const cleanBytes = new Uint8Array([1, 2, 3, 4]);
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({ drawImage }),
        toBlob: vi.fn((cb: (b: Blob | null) => void, mime: string) => {
          cb(new Blob([cleanBytes], { type: mime }));
        })
      };

      vi.stubGlobal('createImageBitmap', createImageBitmapMock);
      vi.stubGlobal('document', {
        createElement: vi.fn().mockReturnValue(fakeCanvas)
      });

      const original = new File([new Uint8Array([0xff, 0xd8, 0x00, 0x01, 0x02])], 'tacos.jpg', {
        type: 'image/jpeg'
      });

      const stripped = await stripImageExif(original);
      expect(stripped).not.toBe(original);
      expect(stripped.name).toBe('tacos.jpg');
      expect(stripped.type).toBe('image/jpeg');
      expect(stripped.size).toBe(cleanBytes.byteLength);
      expect(fakeCanvas.width).toBe(800);
      expect(fakeCanvas.height).toBe(600);
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);

      // Passing the already-stripped file again should be a no-op (no double re-encode)
      const secondPass = await stripImageExif(stripped);
      expect(secondPass).toBe(stripped);
      expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    });

    it('strips image entries inside FormData while leaving non-image entries intact', async () => {
      const cleanBytes = new Uint8Array([9, 8, 7]);
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn().mockResolvedValue({ width: 100, height: 100, close: vi.fn() })
      );
      vi.stubGlobal('document', {
        createElement: vi.fn().mockReturnValue({
          width: 0,
          height: 0,
          getContext: vi.fn().mockReturnValue({ drawImage: vi.fn() }),
          toBlob: vi.fn((cb: (b: Blob | null) => void, mime: string) =>
            cb(new Blob([cleanBytes], { type: mime }))
          )
        })
      });

      const img = new File([new Uint8Array([1, 2, 3, 4, 5])], 'photo.png', { type: 'image/png' });
      const gif = new File([new Uint8Array([71, 73, 70])], 'loop.gif', { type: 'image/gif' });
      const fd = new FormData();
      fd.append('file[]', img);
      fd.append('file[]', gif);
      fd.append('note', 'keep-me');

      const sanitized = await stripFormDataImages(fd);
      expect(sanitized).not.toBe(fd);

      const files = sanitized.getAll('file[]') as File[];
      expect(files).toHaveLength(2);
      expect(files[0].size).toBe(cleanBytes.byteLength);
      expect(files[1]).toBe(gif);
      expect(sanitized.get('note')).toBe('keep-me');
    });
  });
});
