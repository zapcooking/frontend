import { stripAttachmentUrlLines, type MediaAttachment } from '$lib/composerMedia';
import { draftHasContent, type DraftFields, type DraftMedia, type SendChoices } from '$lib/composerDrafts';
import type { PollConfig } from '$lib/polls';
import { pollDraftFromRestore } from './pollBridge';

export interface ParsedLegacyNoteDraft {
  fields: DraftFields;
  updatedAt: number;
}

/**
 * Parse a legacy `zapcooking_note_draft:<pubkey>` JSON blob (written by the
 * former PostComposer) into a `composerDrafts` entry.
 *
 * Returns `null` when the payload is empty, invalid, or represents an active
 * `rescheduling` copy (which is temporary and must never be migrated into a
 * standalone note draft).
 */
export function parseLegacyNoteDraft(
  raw: string | null | undefined,
  nowMs = Date.now()
): ParsedLegacyNoteDraft | null {
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  // Temporary copies of scheduled posts being rescheduled are never regular drafts.
  if (parsed.rescheduling) return null;

  const nowSecs = Math.floor(nowMs / 1000);
  const rawMedia: MediaAttachment[] = [];
  if (Array.isArray(parsed.media) && parsed.media.length > 0) {
    for (const m of parsed.media as MediaAttachment[]) {
      if (m && typeof m.url === 'string' && m.url.trim()) {
        rawMedia.push({
          url: m.url.trim(),
          isVideo: !!m.isVideo,
          ...(typeof m.alt === 'string' && m.alt ? { alt: m.alt } : {})
        });
      }
    }
  } else {
    // Older PostComposer drafts stored parallel images/videos arrays + a url-keyed imageAlts map.
    const alts =
      parsed.imageAlts && typeof parsed.imageAlts === 'object' && !Array.isArray(parsed.imageAlts)
        ? (parsed.imageAlts as Record<string, unknown>)
        : {};
    if (Array.isArray(parsed.images)) {
      for (const item of parsed.images) {
        if (typeof item === 'string' && item.trim()) {
          const url = item.trim();
          const altVal = alts[url];
          const alt = typeof altVal === 'string' && altVal ? altVal : undefined;
          rawMedia.push({ url, isVideo: false, ...(alt ? { alt } : {}) });
        }
      }
    }
    if (Array.isArray(parsed.videos)) {
      for (const item of parsed.videos) {
        if (typeof item === 'string' && item.trim()) {
          rawMedia.push({ url: item.trim(), isVideo: true });
        }
      }
    }
  }

  const rawContent =
    typeof parsed.content === 'string'
      ? parsed.content
      : typeof parsed.text === 'string'
        ? parsed.text
        : '';

  // The old composer could also make zap polls, which are gone: one left in a draft
  // keeps its choices and closing time as an ordinary poll.
  const zapPoll =
    parsed.zapPoll && typeof parsed.zapPoll === 'object'
      ? (parsed.zapPoll as Pick<PollConfig, 'options' | 'pollType'> & { closedAt?: number })
      : null;
  const pollObj: PollConfig | null = zapPoll
    ? { options: zapPoll.options, pollType: zapPoll.pollType, endsAt: zapPoll.closedAt }
    : parsed.poll && typeof parsed.poll === 'object'
      ? (parsed.poll as PollConfig)
      : null;
  const poll = pollDraftFromRestore(pollObj, nowSecs);

  const cleanedText =
    !poll && rawMedia.length
      ? stripAttachmentUrlLines(
          rawContent,
          rawMedia.map((a) => a.url).filter(Boolean)
        )
      : rawContent;

  const media: DraftMedia[] = poll
    ? []
    : rawMedia.map((att) => ({
        url: att.url,
        isVideo: !!att.isVideo,
        ...(att.alt ? { alt: att.alt } : {})
      }));

  const replacesUnsent =
    typeof parsed.replacesUnsent === 'string' && parsed.replacesUnsent.trim()
      ? parsed.replacesUnsent.trim()
      : undefined;

  // How a scheduled or unsent post opened again was to go out.
  const sent =
    parsed.send && typeof parsed.send === 'object' ? (parsed.send as Record<string, unknown>) : {};
  const send: SendChoices = {
    ...(sent.pantryOnly === true ? { pantryOnly: true } : {}),
    ...(sent.sensitive === true ? { sensitive: true } : {})
  };

  const fields: DraftFields = {
    kind: poll ? 'poll' : 'note',
    text: cleanedText,
    media,
    poll,
    ...(replacesUnsent ? { replacesUnsent } : {}),
    ...(Object.keys(send).length ? { send } : {})
  };

  if (!draftHasContent(fields)) return null;

  const ts =
    typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt)
      ? parsed.savedAt
      : typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
          ? parsed.timestamp
          : nowMs;

  return { fields, updatedAt: ts };
}
