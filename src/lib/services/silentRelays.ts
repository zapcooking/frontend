/**
 * Relays that connect but never answer. One may hold a newer record, so a save
 * stops for it. If it's still silent when the cook taps Try again, saves go on
 * without it until the page reloads: otherwise a dead relay would stop them for good.
 */
export function createSilentRelays() {
  /** Saves don't stop for these any more. */
  const skipped = new Set<string>();
  /** What the last save stopped for. */
  let stoppedFor: readonly string[] = [];

  return {
    /**
     * Call after each read before a save. False when it has to stop.
     * `enough`: the relays that did answer are enough to load by.
     * `tapped`: the cook tapped Try again for this save.
     */
    goOn(read: { enough: boolean; silent: readonly string[] }, tapped: boolean): boolean {
      const silent = read.enough ? read.silent.filter((url) => !skipped.has(url)) : [];
      const accepted = silent.every((url) => tapped && stoppedFor.includes(url));
      if (read.enough && accepted) {
        for (const url of silent) skipped.add(url);
        stoppedFor = [];
        return true;
      }
      stoppedFor = silent;
      return false;
    },

    clear(): void {
      skipped.clear();
      stoppedFor = [];
    }
  };
}

export type SilentRelays = ReturnType<typeof createSilentRelays>;
