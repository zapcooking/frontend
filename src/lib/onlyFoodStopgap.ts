/**
 * Temporary stopgap — remove when curated feed replaces OnlyFood.
 *
 * Hides specific spam accounts from the Global Food (OnlyFood) feed only.
 * Not a moderation system: no UI, no persistence, no other surface reads it.
 */

// Temporary stopgap — remove when curated feed replaces OnlyFood.
export const ONLYFOOD_BLOCKED_PUBKEYS: ReadonlySet<string> = new Set([
  // npub1r069yjws95tycya0pc805vcg69t74up6tdlmawr08f8t8m26zmnsmz0gaw ("ytmeta4", YouTube-mirror bot)
  '1bf45249d02d164c13af0e0efa3308d157eaf03a5b7fbeb86f3a4eb3ed5a16e7',
  // Three spam accounts, blocked 2026-12-21
  '3c0102537468870c595b65aac0e15869d18e268c055ad044c0aa40db5222b903',
  '22cdf49c0c0b39ab4d7eafb500e1ca69efa7a0c91edf418d9a848b6f18997a67',
  'e859f7912433cf3d3551e07dc31f9c964d4b464e3ff1449ddf0c2fbf8abc8d7f'
]);

/**
 * False when the event's author is on the OnlyFood stopgap denylist, or when
 * the event is a repost and the author of the note it carries is. A repost is
 * signed by whoever shared it, so its own pubkey says nothing about the note.
 */
export function passesOnlyFoodStopgap(
  event: { pubkey?: string },
  reposted?: { pubkey?: string } | null
): boolean {
  return ![event, reposted].some((e) =>
    ONLYFOOD_BLOCKED_PUBKEYS.has((e?.pubkey || '').toLowerCase())
  );
}
