import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhotoNotCleanError, stripFormDataImages, stripImageExif } from './imageExif';

const photo = (name: string, type: string) =>
  new File(
    [new Uint8Array(readFileSync(new URL(`./fixtures/photo/${name}`, import.meta.url)))],
    name,
    { type }
  );
const textOf = async (file: Blob) => Buffer.from(await file.arrayBuffer()).toString('latin1');

/** Redrawing is the browser's work: this stands in for it. */
function browserRedraws(alpha = 255) {
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({
        drawImage() {},
        getImageData: () => ({ data: [0, 0, 0, alpha] })
      }),
      toBlob: (done: (b: Blob) => void, type: string) => done(new Blob(['redrawn'], { type }))
    })
  });
}

describe('imageExif', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('stripImageExif', () => {
    it('saves a HEIC as a JPEG, or a PNG if it can be seen through', async () => {
      const heic = new File(['\0\0\0\x18ftypheic\0\0\0\0mif1heic GPS'], 'IMG_1.HEIC', {
        type: 'image/heic'
      });
      browserRedraws();
      const jpeg = await stripImageExif(heic);
      expect([jpeg.name, jpeg.type, await jpeg.text()]).toEqual([
        'IMG_1.jpg',
        'image/jpeg',
        'redrawn'
      ]);
      browserRedraws(0);
      const png = await stripImageExif(heic);
      expect([png.name, png.type]).toEqual(['IMG_1.png', 'image/png']);
    });

    it('copies a photo that redrawing would make too big', async () => {
      browserRedraws();
      const copied = await stripImageExif(photo('gps.jpg', 'image/jpeg'), 5);
      expect(await textOf(copied)).not.toMatch(/redrawn|GPSLat|40\.6892|TestCam/);
      const redrawn = await stripImageExif(photo('gps.jpg', 'image/jpeg'), 7);
      expect(await textOf(redrawn)).toBe('redrawn');
    });

    it('never redraws a photo that moves', async () => {
      browserRedraws();
      for (const [name, type] of [
        ['gps-moving.gif', 'image/gif'],
        ['gps-moving.webp', 'image/webp'],
        ['gps-moving.png', 'image/png']
      ]) {
        const clean = await stripImageExif(photo(name, type));
        expect([clean.name, clean.type]).toEqual([name, type]);
        expect(await textOf(clean)).not.toMatch(/redrawn|GPSLat|40\.6892|TestCam/);
      }
    });

    it('copies a photo the browser cannot redraw, whatever its type says', async () => {
      const clean = await stripImageExif(photo('gps.jpg', 'image/heic'));
      expect([clean.name, clean.type]).toEqual(['gps.jpg', 'image/jpeg']);
      expect(await textOf(clean)).not.toMatch(/GPSLat|40\.6892|TestCam/);
    });

    it('refuses what it can neither redraw nor copy', async () => {
      const jpeg = await photo('gps.jpg', '').arrayBuffer();
      const gone = photo('gps.jpg', 'image/jpeg');
      gone.arrayBuffer = () => Promise.reject(new Error('gone'));
      for (const file of [
        new File(['\0\0\0\x18ftypheic\0\0\0\0mif1heic GPS'], 'a.heic', { type: 'image/heic' }),
        new File([jpeg.slice(0, 900)], 'cut.jpg', { type: 'image/jpeg' }),
        new File([], 'empty.png', { type: 'image/png' }),
        gone
      ]) {
        await expect(stripImageExif(file)).rejects.toThrow(PhotoNotCleanError);
      }
      // A cut-off GIF is refused even though a browser can draw its first frame.
      browserRedraws();
      const gif = await photo('gps-moving.gif', '').arrayBuffer();
      await expect(
        stripImageExif(new File([gif.slice(0, 5000)], 'a.gif', { type: 'image/gif' }))
      ).rejects.toThrow("couldn't remove location data from this photo");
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

      const img = photo('gps.png', 'image/png');
      const clip = new File(['clip'], 'clip.mp4', { type: 'video/mp4' });
      const fd = new FormData();
      fd.append('file[]', img);
      fd.append('file[]', clip);
      fd.append('note', 'keep-me');

      const sanitized = await stripFormDataImages(fd);
      expect(sanitized).not.toBe(fd);

      const files = sanitized.getAll('file[]') as File[];
      expect(files).toHaveLength(2);
      expect(files[0].size).toBe(cleanBytes.byteLength);
      expect(files[1]).toBe(clip);
      expect(sanitized.get('note')).toBe('keep-me');
    });
  });
});
