/**
 * Fail-closed metadata & location cleaner for Monocomposer uploads.
 *
 * Sidecar's vendored `composer-core.js` strips private segments on JPEGs only,
 * leaving PNG/WebP/GIF/AVIF photos and MP4/MOV videos (and their original
 * filenames) untouched. Wrapping the composer's media entry points here runs
 * every photo through Zap Cooking's `stripImageExif` and every video through
 * `removeVideoLocation` BEFORE anything is staged in IndexedDB or uploaded to
 * Blossom / nostr.build.
 *
 * Both cleaners memoize already-cleaned File instances in a WeakSet, so a file
 * that passes through both pre-stage cleaning and a wrapped composer method is
 * never re-encoded twice.
 */
import { stripImageExif } from '$lib/imageExif';
import { removeVideoLocation } from '$lib/mediaUpload';
import { photoType } from '$lib/photoPieces';
import { looksLikeMp4 } from '$lib/video/cleanMp4';

const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|ogv)$/i;
const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?|svg)$/i;

export interface ComposerMediaApi {
  prepareMedia(file: File, opts?: { downscale?: boolean; pasted?: boolean }): Promise<File>;
  uploadMedia(
    file: File,
    pubkey: string,
    opts?: { pasted?: boolean; info?: Record<string, unknown> }
  ): Promise<string>;
  stageMedia(
    file: File,
    pubkey: string,
    opts?: { pasted?: boolean }
  ): Promise<Record<string, unknown>>;
}

/**
 * Strip private metadata / GPS location from a photo or video before staging
 * or uploading. Fails closed: throws without returning an uncleaned file if
 * the format is unsupported or cleaning fails.
 */
export async function cleanComposerMediaFile(file: File): Promise<File> {
  if (!file) throw new Error('Choose an image or video');

  const mime = (file.type || '').toLowerCase();
  const name = file.name || '';

  if (mime.startsWith('video/')) {
    return await removeVideoLocation(file);
  }
  if (mime.startsWith('image/')) {
    return await stripImageExif(file);
  }
  if (VIDEO_EXT_RE.test(name)) {
    return await removeVideoLocation(file);
  }
  if (IMAGE_EXT_RE.test(name)) {
    return await stripImageExif(file);
  }

  // Fallback for files with no MIME type and no recognizable extension (e.g.
  // pasted or renamed files): sniff magic bytes, checking photoType before
  // looksLikeMp4 so HEIC/AVIF `ftyp` headers route to stripImageExif.
  const head = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  if (photoType(head) !== null) {
    return await stripImageExif(file);
  }
  if (head.length >= 8 && looksLikeMp4(head)) {
    return await removeVideoLocation(file);
  }

  throw new Error('Choose an image or video');
}

/**
 * Wrap a Sidecar composer instance so every media entry point (`prepareMedia`,
 * `stageMedia`, `uploadMedia`) runs Zap Cooking's fail-closed photo and video
 * location removal first.
 */
export function wrapComposerWithMediaCleaner<T extends ComposerMediaApi>(composer: T): T {
  return {
    ...composer,
    async prepareMedia(file: File, opts?: { downscale?: boolean; pasted?: boolean }) {
      const clean = await cleanComposerMediaFile(file);
      return composer.prepareMedia(clean, opts);
    },
    async stageMedia(file: File, pubkey: string, opts?: { pasted?: boolean }) {
      const clean = await cleanComposerMediaFile(file);
      return composer.stageMedia(clean, pubkey, opts);
    },
    async uploadMedia(
      file: File,
      pubkey: string,
      opts?: { pasted?: boolean; info?: Record<string, unknown> }
    ) {
      const clean = await cleanComposerMediaFile(file);
      return composer.uploadMedia(clean, pubkey, opts);
    }
  };
}
