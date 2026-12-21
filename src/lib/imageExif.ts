/**
 * Takes the location, camera details and everything else that isn't the picture
 * out of a photo before it's uploaded.
 *
 * A still photo is redrawn on a canvas, which keeps only its pixels, the right
 * way up. That also turns formats like HEIC into a JPEG, where the browser can
 * open them. Animated photos, and ones the browser can't redraw, are copied
 * without those details instead (`photoPieces.ts`). What neither can do is
 * refused, so a photo is never sent as it was.
 */
import { copyPicture, isMoving, photoType } from './photoPieces';

export class PhotoNotCleanError extends Error {
  /** `sent` is for a photo that's looked at and not published. */
  constructor(done: 'uploaded' | 'sent' = 'uploaded') {
    super(
      `We couldn't remove location data from this photo, so it wasn't ${done}. Try another photo, or a screenshot of this one.`
    );
  }
}

const LOSSY_QUALITY = 0.92;
/** What a canvas can save without changing the format. */
const CANVAS_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

/** Files already cleaned, so one that passes through twice isn't redrawn twice. */
const cleanPhotos = new WeakSet<File>();

async function decodeImageSource(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
} | null> {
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

/** By its type or name, or by what's in it when neither says. */
async function isPhoto(file: File): Promise<boolean> {
  if (file.type) return file.type.startsWith('image/');
  if (/\.(jpe?g|png|webp|gif|heic|heif|avif)$/i.test(file.name)) return true;
  return photoType(new Uint8Array(await file.slice(0, 256).arrayBuffer())) !== null;
}

/** True if any of it can be seen through, which a JPEG can't hold. */
function isSeeThrough(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

async function redraw(file: File, type: string | null): Promise<Blob | null> {
  let decoded: Awaited<ReturnType<typeof decodeImageSource>> = null;
  try {
    decoded = await decodeImageSource(file);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) return null;

    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(decoded.source, 0, 0, decoded.width, decoded.height);

    const keepsType = type !== null && CANVAS_TYPES.includes(type);
    const saveAs = keepsType
      ? type
      : isSeeThrough(ctx, decoded.width, decoded.height)
        ? 'image/png'
        : 'image/jpeg';
    const blob = await canvasToBlob(
      canvas,
      saveAs,
      saveAs === 'image/png' ? undefined : LOSSY_QUALITY
    );
    return blob?.size ? blob : null;
  } catch {
    return null;
  } finally {
    decoded?.cleanup();
  }
}

/** `photo.heic` saved as a JPEG is `photo.jpg`. */
function nameFor(name: string, type: string): string {
  const now = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const right = EXTENSIONS[type];
  if (!right || now === right || (now === 'jpeg' && right === 'jpg')) return name;
  return `${now ? name.slice(0, -now.length - 1) : name}.${right}`;
}

/**
 * A copy of the photo with nothing in it but the picture. Throws
 * `PhotoNotCleanError`, with a message for the person, if it can't make one.
 *
 * Redrawing can make a photo bigger. One that would grow past `maxBytes` is
 * copied instead, which never makes it noticeably bigger.
 */
export async function stripImageExif(file: File, maxBytes = Infinity): Promise<File> {
  if (cleanPhotos.has(file)) return file;

  const bytes = await file.arrayBuffer().then(
    (buffer) => new Uint8Array(buffer),
    () => {
      throw new PhotoNotCleanError();
    }
  );
  const type = photoType(bytes);
  const copy = () => {
    const clean = copyPicture(bytes);
    return clean && new Blob([clean], { type: type! });
  };
  const redrawn = isMoving(bytes) ? null : await redraw(file, type);
  const blob = redrawn && redrawn.size <= maxBytes ? redrawn : copy() || redrawn;
  if (!blob) throw new PhotoNotCleanError();

  const clean = new File([blob], nameFor(file.name, blob.type), { type: blob.type });
  cleanPhotos.add(clean);
  return clean;
}

/**
 * `stripImageExif` for a photo that's sent to be looked at, not published. The
 * message says so if it's refused.
 */
export async function cleanPhotoToSend(file: File, maxBytes: number): Promise<File> {
  try {
    return await stripImageExif(file, maxBytes);
  } catch (error) {
    throw error instanceof PhotoNotCleanError ? new PhotoNotCleanError('sent') : error;
  }
}

/**
 * Return a copy of `formData` with every photo in it passed through
 * `stripImageExif`. Videos and anything else are left alone. Returns the
 * original `formData` if no entry changed.
 */
export async function stripFormDataImages(formData: FormData): Promise<FormData> {
  const entries: Array<[string, FormDataEntryValue]> = [];
  let changed = false;

  for (const [key, value] of formData.entries()) {
    if (typeof File !== 'undefined' && value instanceof File && (await isPhoto(value))) {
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
