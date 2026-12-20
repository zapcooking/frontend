import { stripAttachmentUrlLines, type MediaAttachment } from '$lib/composerMedia';
import { draftHasContent, type DraftFields, type DraftMedia } from '$lib/composerDrafts';
import type { PollConfig, ZapPollConfig } from '$lib/polls';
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
  const rawMedia = Array.isArray(parsed.media)
    ? (parsed.media as MediaAttachment[]).filter((m) => m && typeof m.url === 'string' && m.url.trim())
    : [];
  const rawContent =
    typeof parsed.content === 'string'
      ? parsed.content
      : typeof parsed.text === 'string'
        ? parsed.text
        : '';

  const pollObj =
    parsed.poll && typeof parsed.poll === 'object' ? (parsed.poll as PollConfig) : null;
  const zapPollObj =
    parsed.zapPoll && typeof parsed.zapPoll === 'object' ? (parsed.zapPoll as ZapPollConfig) : null;
  const poll = pollDraftFromRestore(pollObj, zapPollObj, nowSecs);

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

  const fields: DraftFields = {
    kind: poll ? 'poll' : 'note',
    text: cleanedText,
    media,
    poll
  };

  if (!draftHasContent(fields)) return null;

  const ts =
    typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
        ? parsed.timestamp
        : nowMs;

  return { fields, updatedAt: ts };
}
