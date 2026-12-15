/**
 * NIP-36 Sensitive Content / Content Warning helpers.
 *
 * A `["content-warning", "<optional reason>"]` tag marks an event as having
 * sensitive or spoiler content that clients should hide behind an explicit
 * reveal control.
 */

export interface TagBearingEvent {
  tags?: string[][];
}

/**
 * Extract the NIP-36 content warning from an event.
 * Returns `null` if the event has no `content-warning` tag,
 * `""` if the tag is present without a reason, or the trimmed reason string.
 */
export function getContentWarning(event: TagBearingEvent | null | undefined): string | null {
  if (!event?.tags?.length) return null;
  const tag = event.tags.find((t) => t[0] === 'content-warning');
  if (!tag) return null;
  return (tag[1] ?? '').trim();
}

/**
 * Build a NIP-36 `content-warning` tag.
 */
export function buildContentWarningTag(reason: string): [string, string] {
  return ['content-warning', reason.trim()];
}
