/**
 * The Bite someone is working on: one per account, kept on this device until a
 * relay confirms it. The video file itself isn't kept, only where it was
 * uploaded to.
 */
import { draftKey } from '$lib/draftStorage';
import type { NostrEvent } from '$lib/relayCollect';

const BITE_DRAFT = 'zapcooking_bite_draft';
export const MAX_TITLE = 100;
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
  title: string;
  caption: string;
  recipe: { a: string; title: string } | null;
  video: UploadedVideo | null;
  /** The event as last signed. A retry sends this one again. */
  signed: NostrEvent | null;
}

export function newBiteDraft(): BiteDraft {
  const d = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return { d, title: '', caption: '', recipe: null, video: null, signed: null };
}

export const isBlank = (draft: BiteDraft) =>
  !draft.title.trim() && !draft.caption.trim() && !draft.recipe && !draft.video && !draft.signed;

export function loadBiteDraft(pubkey: string): BiteDraft | null {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey(BITE_DRAFT, pubkey)) ?? 'null');
    return draft && typeof draft.d === 'string' ? { ...newBiteDraft(), ...draft } : null;
  } catch {
    return null;
  }
}

/** Save it, or clear it when there's nothing in it. False if it couldn't be. */
export function saveBiteDraft(pubkey: string, draft: BiteDraft | null): boolean {
  if (!pubkey) return false;
  try {
    const key = draftKey(BITE_DRAFT, pubkey);
    if (!draft || isBlank(draft)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch (error) {
    console.error('[Bites] Draft not saved:', error);
    return false;
  }
}
