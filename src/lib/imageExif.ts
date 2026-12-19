/**
 * Client-side EXIF / GPS / camera metadata stripping for raster image uploads.
 *
 * Phone photos routinely embed precise GPS coordinates, camera serial numbers,
 * and timestamps in EXIF/XMP/IPTC headers. Re-encoding raster images through an
 * HTML canvas discards all non-pixel metadata while preserving EXIF orientation
 * (modern browsers apply orientation automatically in `createImageBitmap` /
 * `HTMLImageElement` decode).
 *
 * Animated GIFs, animated WebPs, SVGs, videos, and non-image files are returned
 * untouched. In non-browser environments or on any decode/encode error, the
 * original file is returned so uploads are never blocked.
 */

const STRIPPABLE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp'
]);

const EXTENSION_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp'
};

const DEFAULT_LOSSY_QUALITY = 0.92;

/** Tracks files already re-encoded so nested upload wrappers don't re-encode twice. */
const strippedFiles = new WeakSet<File>();

/**
 * Determine the canonical output MIME type if `file` is a static raster photo
 * safe to re-encode via canvas, or null if it should be left untouched.
 */
export function resolveStrippableMimeType(file: Pick<File, 'type' | 'name'>): string | null {
  const rawType = (file.type || '').toLowerCase().trim();
  if (rawType) {
    if (!STRIPPABLE_MIME_TYPES.has(rawType)) return null;
    return rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  }

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_TO_MIME[ext] ?? null;
}

/**
 * Detect animated WebP files by inspecting the RIFF/WEBP header for an `ANIM`
 * chunk (VP8X animated flag or ANIM fourcc in the header bytes).
 */
export async function isAnimatedWebp(file: Blob): Promise<boolean> {
  try {
    const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    if (header.length < 16) return false;
    // RIFF....WEBP
    const riff = String.fromCharCode(header[0], header[1], header[2], header[3]);
    const webp = String.fromCharCode(header[8], header[9], header[10], header[11]);
    if (riff !== 'RIFF' || webp !== 'WEBP') return false;

    // VP8X chunk at offset 12 has feature flags byte at offset 20; bit 1 (0x02) = Animation
    const chunk = String.fromCharCode(header[12], header[13], header[14], header[15]);
    if (chunk === 'VP8X' && header.length > 20 && (header[20] & 0x02) !== 0) {
      return true;
    }

    // Fallback scan for 'ANIM' fourcc inside header bytes
    for (let i = 12; i <= header.length - 4; i++) {
      if (
        header[i] === 0x41 && // A
        header[i + 1] === 0x4e && // N
        header[i + 2] === 0x49 && // I
        header[i + 3] === 0x4d // M
      ) {
        return true;
      }
    }
  } catch {
    // If header inspection fails, assume static
  }
  return false;
}

async function decodeImageSource(
  file: File
): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void } | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close()
      };
    } catch {
      // Fall through to HTMLImageElement
    }
  }

  if (typeof Image === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl)
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Strip EXIF/GPS/IPTC/XMP metadata from a raster photo by re-encoding pixels
 * onto a clean canvas. Safe to call on any `File` — non-images, GIFs, SVGs,
 * animated WebPs, already-stripped files, and non-browser environments return
 * the original `File` unchanged.
 */
export async function stripImageExif(file: File): Promise<File> {
  if (strippedFiles.has(file)) {
    return file;
  }

  if (typeof document === 'undefined' || typeof File === 'undefined') {
    return file;
  }

  const mimeType = resolveStrippableMimeType(file);
  if (!mimeType) {
    return file;
  }

  if (mimeType === 'image/webp' && (await isAnimatedWebp(file))) {
    return file;
  }

  let decoded: Awaited<ReturnType<typeof decodeImageSource>> = null;
  try {
    decoded = await decodeImageSource(file);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return file;
    }

    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return file;
    }

    ctx.drawImage(decoded.source, 0, 0, decoded.width, decoded.height);

    const quality = mimeType === 'image/png' ? undefined : DEFAULT_LOSSY_QUALITY;
    const blob = await canvasToBlob(canvas, mimeType, quality);
    if (!blob || blob.size === 0) {
      return file;
    }

    const cleanFile = new File([blob], file.name, {
      type: blob.type || mimeType,
      lastModified: Date.now()
    });
    strippedFiles.add(cleanFile);
    return cleanFile;
  } catch {
    // Never block an upload if canvas re-encoding fails (e.g., tainted/OOM)
    return file;
  } finally {
    decoded?.cleanup();
  }
}

/**
 * Return a copy of `formData` with all strippable image `File` entries passed
 * through `stripImageExif`. Returns the original `formData` if no entry changed.
 */
export async function stripFormDataImages(formData: FormData): Promise<FormData> {
  const entries: Array<[string, FormDataEntryValue]> = [];
  let changed = false;

  for (const [key, value] of formData.entries()) {
    if (typeof File !== 'undefined' && value instanceof File) {
      const cleaned = await stripImageExif(value);
      if (cleaned !== value) changed = true;
      entries.push([key, cleaned]);
    } else {
      entries.push([key, value]);
    }
  }

  if (!changed) {
    return formData;
  }

  const next = new FormData();
  for (const [key, value] of entries) {
    next.append(key, value);
  }
  return next;
}
