/**
 * Cook+ AI alt-text helper shared across the Monocomposer's image editors
 * (Notes, Replies, Reads, Recipes).
 *
 * Works with both locally staged IndexedDB blobs (zero extra network fetch)
 * and remote image URLs (trying direct fetch first, then falling back to
 * /api/media-proxy so CORS-restricted hosts still work).
 */
import { get } from 'svelte/store';
import { fetchRemoteImageForMemeify } from './remoteImage';

export interface AiAltSource {
  url?: string;
  blob?: Blob;
  mime?: string;
  name?: string;
  maxLength?: number;
}

export type AiAltResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

async function sourceToBase64(src: AiAltSource): Promise<string> {
  const { fileToBase64 } = await import('$lib/photoAsk');

  if (src.blob) {
    const type = src.mime || (src.blob.type.startsWith('image/') ? src.blob.type : 'image/jpeg');
    const file = new File([src.blob], src.name || 'image', { type });
    return fileToBase64(file);
  }

  if (!src.url) {
    throw new Error('No image available to describe.');
  }

  // Prefer direct fetch (works for nostr.build / Blossom); fall back to the
  // app's media proxy when the image host lacks CORS headers.
  try {
    const resp = await fetch(src.url);
    if (resp.ok) {
      const blob = await resp.blob();
      const type = blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
      const file = new File([blob], src.name || 'image', { type });
      return fileToBase64(file);
    }
  } catch {
    // Fall through to proxy fetch
  }

  const proxied = await fetchRemoteImageForMemeify(src.url);
  return fileToBase64(proxied.file);
}

export async function generateAiAltText(src: AiAltSource): Promise<AiAltResult> {
  const maxLength = src.maxLength ?? 2000;
  try {
    const [imageBase64, { askAboutPhoto }, { getAuthManager }, { ndk: ndkStore }] = await Promise.all([
      sourceToBase64(src),
      import('$lib/photoAsk'),
      import('$lib/authManager'),
      import('$lib/nostr')
    ]);

    const authManager = getAuthManager();
    if (authManager) await authManager.ensureNip46SignerReady();

    const ndkInstance = get(ndkStore);
    if (!ndkInstance) {
      return { ok: false, error: 'Not connected.' };
    }

    const result = await askAboutPhoto({ ndk: ndkInstance, imageBase64, purpose: 'alt' });
    if (result.ok) {
      return { ok: true, text: result.output.trim().slice(0, maxLength) };
    }
    if (result.code === 'NOT_MEMBER') {
      return {
        ok: false,
        error: 'AI descriptions are a Cook+ feature. Upgrade to generate alt text automatically.'
      };
    }
    if (result.code === 'RATE_LIMITED') {
      return {
        ok: false,
        error: 'You have hit the AI limit for now — please try again a little later.'
      };
    }
    if (result.code === 'NOT_FOOD') {
      return { ok: false, error: 'The AI could not describe this image.' };
    }
    return {
      ok: false,
      error: result.error || 'The AI could not describe this image. Please try again.'
    };
  } catch (err) {
    console.warn('[MonoAltAI] generation failed:', err);
    return {
      ok: false,
      error: 'The image could not be loaded for AI analysis. Describe it manually, or re-upload.'
    };
  }
}
