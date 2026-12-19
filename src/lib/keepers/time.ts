/**
 * Total time for a Keepers request. Stricter than `recipeTotalMinutes`
 * (which the planner keeps using): both prep and cook time must be stated,
 * and stated plainly. "45 min + 4 hours proofing", "1 day" or "varies" is
 * unknown, because reading only the first number would let a long recipe
 * through a short limit. A range counts as its longer end.
 */
const N = '\\d+(?:\\.\\d+)?(?:\\s*[½¼¾])?|[½¼¾]|\\d+\\s+\\d\\/\\d';
const RANGE = `(?:(?:${N})\\s*(?:-|–|—|to)\\s*)?(${N})`;
const HOURS = `${RANGE}\\s*(?:hours?|hrs?|h)`;
const MINUTES = `${RANGE}\\s*(?:minutes?|mins?|m)`;
const PLAIN = new RegExp(`^(?:${HOURS})?(?:\\s*(?:,|and)?\\s*)(?:${MINUTES})?$`);
const BARE = new RegExp(`^${RANGE}$`);
const FRACTION: Record<string, number> = { '½': 0.5, '¼': 0.25, '¾': 0.75 };

function toNumber(raw: string): number {
  const mixed = raw.match(/^(\d+)\s+(\d)\/(\d)$/);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const m = raw.match(/^([\d.]*)\s*([½¼¾]?)$/);
  return (m?.[1] ? Number(m[1]) : 0) + (m?.[2] ? FRACTION[m[2]] : 0);
}

/** Minutes for one plainly stated time, or null. "0 min" is a stated zero. */
export function strictMinutes(raw: string | null | undefined): number | null {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/^[\s*~]+|[\s*.]+$/g, '')
    .replace(/^about\s+/, '')
    .replace(/\s+/g, ' ');
  if (!s) return null;
  const bare = s.match(BARE);
  if (bare) return Math.round(toNumber(bare[1]));
  const m = s.match(PLAIN);
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  return Math.ceil((m[1] ? toNumber(m[1]) * 60 : 0) + (m[2] ? toNumber(m[2]) : 0));
}

/** Prep + cook, or null unless both are stated. */
export function strictTotalMinutes(recipe: {
  prepTime?: string | null;
  cookTime?: string | null;
}): number | null {
  const prep = strictMinutes(recipe.prepTime);
  const cook = strictMinutes(recipe.cookTime);
  if (prep === null || cook === null || prep + cook === 0) return null;
  return prep + cook;
}

/** "20 minutes", "1 hour 30 minutes". */
export function minutesText(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return [h ? part(h, 'hour') : '', m || !h ? part(m, 'minute') : ''].filter(Boolean).join(' ');
}
