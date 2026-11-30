const QUOTED_NOTE_REFERENCE =
  /nostr:(?:nevent1[023456789acdefghjklmnpqrstuvwxyz]+|note1[023456789acdefghjklmnpqrstuvwxyz]+|naddr1[023456789acdefghjklmnpqrstuvwxyz]+)/g;

/** Remove embedded quote references without collapsing the author's line breaks.
 *
 * `naddr1` is included alongside nevent/note: a quote of an addressable
 * video (NIP-18 `q` coordinate + the `nostr:naddr` in the text, benchmark
 * 2) renders in the feed's quote slot, so the inline reference must go or
 * the video card shows twice. */
export function stripQuotedNoteReferences(content: string): string {
  if (!content) return '';

  return content.replace(QUOTED_NOTE_REFERENCE, '').trim();
}
