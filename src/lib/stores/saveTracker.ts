/**
 * What the planner and grocery stores know about their saves, for Dinner
 * changes: which weeks or lists have edits that haven't reached a relay, the
 * newest version this device has seen, and when a checked version was put in
 * place. Both stores keep their own debounced saving; this only records it.
 */
export function createSaveTracker() {
  const edits = new Map<string, number>();
  const saved = new Map<string, number>();
  const versions = new Map<string, number>();
  const adoptions = new Map<string, number>();
  const running = new Map<string, Set<Promise<unknown>>>();
  let generation = 0;

  const isDirty = (id: string) => (edits.get(id) ?? 0) > (saved.get(id) ?? 0);

  /** Record a save in progress, so `settle` can wait for it. */
  function track<T>(id: string, work: Promise<T>): Promise<T> {
    const set = running.get(id) ?? new Set();
    running.set(id, set.add(work));
    const done = () => void set.delete(work);
    work.then(done, done);
    return work;
  }

  /** Date (seconds) of the newest version seen, or 0. */
  const version = (id: string) => versions.get(id) ?? 0;

  function sawVersion(id: string, createdAt: number | undefined): void {
    if (createdAt && createdAt > version(id)) versions.set(id, createdAt);
  }

  return {
    isDirty,
    track,
    version,
    sawVersion,

    /** A local edit was made. */
    edited: (id: string): void => void edits.set(id, (edits.get(id) ?? 0) + 1),

    /** Call the result once the edits made so far are saved, or were there already. */
    mark(id: string): () => void {
      const edit = edits.get(id) ?? 0;
      const startedIn = generation;
      return () => {
        if (startedIn === generation) saved.set(id, Math.max(edit, saved.get(id) ?? 0));
      };
    },

    /** Runs one save. Edits made before it count as saved once it succeeds. */
    async run(id: string, save: () => Promise<number | undefined>): Promise<void> {
      const edit = edits.get(id) ?? 0;
      const startedIn = generation;
      const createdAt = await save();
      // After a sign-out this belongs to the previous account.
      if (startedIn !== generation) return;
      saved.set(id, Math.max(edit, saved.get(id) ?? 0));
      sawVersion(id, createdAt);
    },

    /** Waits for saves in progress, then saves what's left. False when an edit still isn't saved. */
    async settle(id: string, save: () => Promise<void>): Promise<boolean> {
      await Promise.allSettled([...(running.get(id) ?? [])]);
      if (isDirty(id)) await save();
      return !isDirty(id);
    },

    /** A checked version was put in place: fetches that started earlier are out of date. */
    adopted: (id: string): void => void adoptions.set(id, (adoptions.get(id) ?? 0) + 1),
    adoptions: (id: string): number => adoptions.get(id) ?? 0,

    clear(): void {
      generation++;
      for (const map of [edits, saved, versions, adoptions, running]) map.clear();
    }
  };
}
