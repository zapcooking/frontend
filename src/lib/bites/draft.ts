/**
 * The Bite someone is working on: one per account, kept on this device until a
 * relay confirms it. Its shots and video are in ./media, under `media`.
 */
import { draftKey } from '$lib/draftStorage';
import type { NostrEvent } from '$lib/relayCollect';
import { forgetMedia } from './media';

const BITE_DRAFT = 'zapcooking_bite_draft';
export const MAX_CAPTION = 500;

export interface UploadedVideo {
  url: string;
  mime: string;
  size: number;
  duration: number;
  dim?: { w: number; h: number };
  /** Only when the server confirms it serves this exact file. */
  hash?: string;
  poster?: string;
}

export interface BiteDraft {
  /** The clip's `d`: made once, so every retry and edit is the same Bite. */
  d: string;
  caption: string;
  recipe: { a: string; title: string } | null;
  video: UploadedVideo | null;
  /** The event as last signed. A retry sends this one again. */
  signed: NostrEvent | null;
  /** Where its shots and video are kept on this device, once there are any. */
  media: string | null;
}

/** Drafts this browser wouldn't store: they last as long as the page does. */
const unstored = new Map<string, BiteDraft>();

export const randomId = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

export const newBiteDraft = (): BiteDraft => ({
  d: randomId(),
  caption: '',
  recipe: null,
  video: null,
  signed: null,
  media: null
});

export const isBlank = (draft: BiteDraft) =>
  !draft.caption.trim() && !draft.recipe && !draft.video && !draft.signed && !draft.media;

export function loadBiteDraft(pubkey: string): BiteDraft | null {
  const held = unstored.get(pubkey);
  if (held) return held;
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey(BITE_DRAFT, pubkey)) ?? 'null');
    if (typeof saved?.d !== 'string') return null;
    // Drafts used to have a title of their own.
    const { title, ...draft } = { ...newBiteDraft(), ...saved };
    if (title?.trim()) draft.caption = [title.trim(), draft.caption].filter(Boolean).join('\n');
    return draft;
  } catch {
    return null;
  }
}

/**
 * Save it, or clear it and its video when there's nothing in it. False if this
 * device wouldn't store it: it's then kept until the page closes.
 */
export function saveBiteDraft(pubkey: string, draft: BiteDraft | null): boolean {
  if (!pubkey) return false;
  const key = draftKey(BITE_DRAFT, pubkey);
  const gone = !draft || isBlank(draft);
  unstored.delete(pubkey);
  if (gone) void forgetMedia(pubkey);
  try {
    if (gone) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch (error) {
    console.error('[Bites] Draft not saved:', error);
    if (!gone) unstored.set(pubkey, draft);
    return false;
  }
}
