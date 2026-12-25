/**
 * The other copies of a note the feed has already shown once: the note itself,
 * or other people's reposts of it. A feed shows one copy and drops the rest,
 * so when that one goes (its reposter was muted after it was shown) the note
 * needs another to stand on.
 *
 * Callers only keep copies the current view would have shown.
 */
export interface NoteCopy {
  id: string;
  content?: string;
}

export class NoteCopies<T extends NoteCopy> {
  /** note id → who it came through ('' for the note itself) → the copy */
  private byNote = new Map<string, Map<string, T>>();

  /** `through` is the reposter, or null for the note itself. */
  keep(copy: T, through: string | null): void {
    if (!copy.id) return;
    let copies = this.byNote.get(copy.id);
    if (!copies) this.byNote.set(copy.id, (copies = new Map()));
    if (!copies.has(through ?? '')) copies.set(through ?? '', copy);
  }

  /**
   * The first copy kept that is still allowed. One with text comes before a
   * repost that only names the note, which would show as an empty post.
   */
  find(noteId: string, allowed: (copy: T) => boolean): T | null {
    const copies = [...(this.byNote.get(noteId)?.values() ?? [])].filter(allowed);
    return copies.find((copy) => copy.content) ?? copies[0] ?? null;
  }

  clear(): void {
    this.byNote.clear();
  }
}
