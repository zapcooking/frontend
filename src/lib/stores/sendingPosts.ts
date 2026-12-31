import { get, writable } from 'svelte/store';

/**
 * Posts and replies on their way out, shown dimmed where they will land.
 *
 * A post is here from the moment the composer lets go of it. Once sent it stays, at full
 * strength, until the page has the real one (`settleSent`), so it doesn't blink out in
 * between. Not for long, though: a feed may never list it (Following without yourself).
 * One that is stopped or fails is taken away: its words are back in the drafts.
 */
export interface SendingPost {
  id: string;
  pubkey: string;
  /** The note it answers, or null for a post of its own. */
  targetId: string | null;
  kind: number;
  content: string;
  tags: string[][];
  createdAt: number;
  /** Goes to the Pantry relay alone. */
  pantryOnly: boolean;
  state: 'mining' | 'sending' | 'sent';
}

/** As long as the toast that says it was posted, and links to it. */
export const SENT_SHOWN_MS = 12_000;

type Arrived = { pubkey: string; content: string; created_at?: number };

const store = writable<SendingPost[]>([]);
let counter = 0;

export const sendingPosts = { subscribe: store.subscribe };

/** @param post.createdAt the event's own time, when it has one already. */
export function addSendingPost(
  post: Omit<SendingPost, 'id' | 'createdAt' | 'pantryOnly'> & {
    createdAt?: number;
    pantryOnly?: boolean;
  }
): string {
  const id = `sending-${++counter}`;
  store.update((all) => [
    ...all,
    { createdAt: Math.floor(Date.now() / 1000), pantryOnly: false, ...post, id }
  ]);
  return id;
}

export function markSendingPost(id: string, state: 'sending' | 'sent'): void {
  store.update((all) => all.map((p) => (p.id === id ? { ...p, state } : p)));
  if (state === 'sent') setTimeout(() => forgetSent((p) => p.id === id), SENT_SHOWN_MS);
}

/** The attempt is over. Nothing to do for one that was sent: `settleSent` takes it. */
export function endSendingPost(id: string): void {
  store.update((all) => all.filter((p) => p.id !== id || p.state === 'sent'));
}

/** The reader left the page a sent post was waiting on. */
export function forgetSent(isHere: (post: SendingPost) => boolean): void {
  store.update((all) => all.filter((p) => p.state !== 'sent' || !isHere(p)));
}

/**
 * Take away the posts these events are the real copies of. By what they say, not by id:
 * mining changes the id, and a relay can hand the event back before the send is over.
 */
export function settleSent(sending: SendingPost[], events: Arrived[]): void {
  if (!sending.length) return;
  const isIn = (p: SendingPost) =>
    events.some(
      (e) =>
        e.pubkey === p.pubkey &&
        e.content === p.content &&
        (e.created_at ?? 0) >= p.createdAt - 5
    );
  const settled = new Set(sending.filter(isIn).map((p) => p.id));
  if (settled.size && get(store).some((p) => settled.has(p.id))) {
    store.update((all) => all.filter((p) => !settled.has(p.id)));
  }
}
