/**
 * The post a repost (NIP-18) is about: the signed copy inside it, or else the
 * original from the relays. A repost often holds no copy at all.
 */
import { verifyEvent, type Event as SignedEvent } from 'nostr-tools';

interface Repost {
  content?: string;
  tags?: string[][];
}

const HEX_ID = /^[0-9a-f]{64}$/;

const signed = ({ id, pubkey, created_at, kind, tags, content, sig }: SignedEvent): boolean => {
  try {
    // Only these fields: verifyEvent trusts an object marked as checked before,
    // and a spread would take that mark along.
    return verifyEvent({ id, pubkey, created_at, kind, tags, content, sig });
  } catch {
    return false;
  }
};

const named = (repost: Repost): string[] =>
  (Array.isArray(repost.tags) ? repost.tags : [])
    .filter((t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string')
    .map((t) => t[1]);

/** The feed asks several times for each repost, and a signature is slow to check. */
const checked = new WeakMap<Repost, SignedEvent | null>();

/** The copy inside, if its author signed it and it's the post the repost names. */
export function signedCopy(repost: Repost): SignedEvent | null {
  const known = checked.get(repost);
  if (known !== undefined) return known;
  let copy: SignedEvent | null = null;
  try {
    const inner = JSON.parse(repost.content || 'null');
    const ids = named(repost);
    if (inner && (!ids.length || ids.includes(inner.id)) && signed(inner)) copy = inner;
  } catch {
    // Not JSON: no copy.
  }
  checked.set(repost, copy);
  return copy;
}

/** As many ids as go into one request. */
const MAX_IDS = 100;
/** Wait this long for more reposts, so a page of them makes one request. */
const GATHER_MS = 50;

/**
 * Originals of the reposts without a usable copy. `get` answers at once: the
 * note, or null and it's asked for. Each note is asked for once until `clear`.
 */
export class RepostOriginals<R extends Repost> {
  private found = new Map<string, SignedEvent>();
  private asked = new Set<string>();
  private next: string[] = [];
  /** note id → the reposts waiting for it, each with the view it was for */
  private waiting = new Map<string, Map<R, string>>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * `fetchNotes` asks the relays, `view` names the list on screen, and `ready`
   * gets a repost whose note is here, if that list is still the same one.
   */
  constructor(
    private fetchNotes: (ids: string[]) => Promise<SignedEvent[]>,
    private view: () => string,
    private ready: (repost: R) => void
  ) {}

  get(repost: R): SignedEvent | null {
    const id = named(repost)[0];
    if (!id || !HEX_ID.test(id)) return null;
    const note = this.found.get(id);
    if (note) return note;
    if (!this.asked.has(id)) {
      this.asked.add(id);
      this.next.push(id);
      this.waiting.set(id, new Map());
      this.timer ??= setTimeout(() => void this.ask(), GATHER_MS);
    }
    this.waiting.get(id)?.set(repost, this.view());
    return null;
  }

  private async ask(): Promise<void> {
    this.timer = null;
    const ids = this.next.splice(0, MAX_IDS);
    if (this.next.length) this.timer = setTimeout(() => void this.ask(), GATHER_MS);
    const { waiting } = this;
    let notes: SignedEvent[] = [];
    try {
      notes = await this.fetchNotes(ids);
    } catch {
      // Not found this time.
    }
    // Cleared in the meantime: the list started again and asks for itself.
    if (waiting !== this.waiting) return;
    for (const note of notes) {
      if (ids.includes(note.id) && !this.found.has(note.id) && signed(note)) {
        this.found.set(note.id, note);
      }
    }
    for (const id of ids) {
      const reposts = waiting.get(id);
      waiting.delete(id);
      if (!this.found.has(id)) continue;
      for (const [repost, view] of reposts ?? []) if (view === this.view()) this.ready(repost);
    }
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.next = [];
    this.found.clear();
    this.asked.clear();
    this.waiting = new Map();
  }
}
