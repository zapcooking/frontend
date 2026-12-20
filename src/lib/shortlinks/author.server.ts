import { nip19, verifyEvent, type Event } from 'nostr-tools';

/**
 * Whether a link's post, recipe, pack or profile really is this account's.
 *
 * An naddr and an npub say whose they are. A note's link only has the note's id, and any
 * author in it is unchecked, so the signed note has to come with it. Anyone can pass a
 * public note on, so readers can still share.
 */
export function isByAuthor(path: string, pubkey: string, note: unknown): boolean {
  try {
    const decoded = nip19.decode(path.slice(path.lastIndexOf('/') + 1));
    if (decoded.type === 'naddr') return decoded.data.pubkey === pubkey;
    if (decoded.type === 'npub') return decoded.data === pubkey;
    if (decoded.type !== 'note' && decoded.type !== 'nevent') return false;

    const { id, kind, created_at, tags, content, sig, pubkey: author } = note as Event;
    return (
      id === (decoded.type === 'note' ? decoded.data : decoded.data.id) &&
      author === pubkey &&
      verifyEvent({ id, kind, created_at, tags, content, sig, pubkey: author })
    );
  } catch {
    return false;
  }
}
