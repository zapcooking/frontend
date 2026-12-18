/**
 * Prep-view helpers for Sous Chef: equipment, ingredient prep and lead-time
 * steps, read from the recipe's own text with fixed word lists (no AI).
 * Everything found points back to the step or line it came from; nothing
 * is invented, reordered or re-timed.
 */

/** Times mentioned in a step, as written ("20 minutes", "1-2 hours"). */
const TIME_RE =
  /\b(\d+(?:[.,]\d+)?(?:\s*(?:-|–|—|to)\s*\d+(?:[.,]\d+)?)?\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)\b|overnight)\b/gi;

export function stepTimes(text: string): string[] {
  const out: string[] = [];
  for (const m of (text || '').matchAll(TIME_RE)) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** Equipment names, most specific first so "Dutch oven" isn't also "oven". */
const EQUIPMENT: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'Dutch oven', re: /\bdutch ovens?\b/i },
  { name: 'Slow cooker', re: /\b(?:slow cooker|crock[- ]?pot)s?\b/i },
  { name: 'Pressure cooker', re: /\b(?:pressure cooker|instant pot)s?\b/i },
  { name: 'Air fryer', re: /\bair fryers?\b/i },
  { name: 'Oven', re: /\b(?:oven|preheat)\b/i },
  { name: 'Skillet or frying pan', re: /\b(?:skillets?|frying pans?|fry pans?|saut[eé] pans?)\b/i },
  { name: 'Saucepan', re: /\bsauce ?pans?\b/i },
  { name: 'Stockpot or large pot', re: /\b(?:stock ?pots?|large pots?|pots?)\b/i },
  { name: 'Wok', re: /\bwoks?\b/i },
  { name: 'Grill or grill pan', re: /\b(?:grill pans?|grills?)\b/i },
  { name: 'Baking sheet', re: /\b(?:baking sheets?|sheet pans?|baking trays?|cookie sheets?)\b/i },
  { name: 'Baking dish', re: /\b(?:baking dish(?:es)?|casserole dish(?:es)?|roasting pans?)\b/i },
  { name: 'Loaf pan', re: /\bloaf pans?\b/i },
  { name: 'Muffin tin', re: /\bmuffin (?:tins?|pans?)\b/i },
  { name: 'Cake pan', re: /\b(?:cake pans?|springform(?: pans?)?)\b/i },
  { name: 'Blender', re: /\bblender\b/i },
  { name: 'Food processor', re: /\bfood processor\b/i },
  { name: 'Stand or hand mixer', re: /\b(?:stand mixer|hand mixer|electric mixer|mixer)\b/i },
  { name: 'Bowls', re: /\bbowls?\b/i },
  { name: 'Whisk', re: /\bwhisk/i },
  { name: 'Colander or sieve', re: /\b(?:colander|sieve|strainer)s?\b|\bdrain\b/i },
  { name: 'Grater or zester', re: /\b(?:grater|zester|microplane)s?\b/i },
  { name: 'Rolling pin', re: /\brolling pins?\b/i },
  { name: 'Thermometer', re: /\bthermometers?\b/i },
  { name: 'Parchment paper', re: /\bparchment\b/i },
  { name: 'Foil', re: /\b(?:aluminum |aluminium |tin )?foil\b/i },
  { name: 'Tongs', re: /\btongs\b/i }
];

export interface EquipmentItem {
  name: string;
  /** First step that mentions it. */
  step: number;
}

export function equipmentFor(
  steps: ReadonlyArray<{ number: number; text: string }>
): EquipmentItem[] {
  const out: EquipmentItem[] = [];
  for (const { name, re } of EQUIPMENT) {
    // A Dutch oven is a pot: its name alone doesn't mean the oven is used.
    const step = steps.find((s) =>
      re.test(name === 'Oven' ? s.text.replace(/\bdutch ovens?\b/gi, '') : s.text)
    );
    if (step) out.push({ name, step: step.number });
  }
  return out.sort((a, b) => a.step - b.step);
}

const PREP_WORDS = [
  'finely chopped',
  'roughly chopped',
  'chopped',
  'diced',
  'minced',
  'thinly sliced',
  'sliced',
  'grated',
  'shredded',
  'peeled',
  'crushed',
  'cubed',
  'halved',
  'quartered',
  'julienned',
  'zested',
  'juiced',
  'trimmed',
  'rinsed',
  'drained',
  'beaten',
  'melted',
  'softened',
  'room temperature',
  'thawed',
  'toasted',
  'cooked',
  'cut into'
];

/** Prep words in an ingredient line ("1 onion, diced" → ["diced"]). */
export function prepNotesFor(line: string): string[] {
  const lower = (line || '').toLowerCase();
  const found: string[] = [];
  for (const w of PREP_WORDS) {
    if (!new RegExp(`\\b${w}\\b`).test(lower)) continue;
    if (found.some((f) => f.includes(w))) continue;
    found.push(w);
  }
  return found;
}

/** Steps with a lead time worth reading ahead for: preheating, marinating, chilling. */
const LEAD_TIME: ReadonlyArray<{ reason: string; re: RegExp }> = [
  { reason: 'Preheat', re: /\bpre-?heat/i },
  { reason: 'Marinate', re: /\bmarinat/i },
  { reason: 'Soak', re: /\bsoak/i },
  { reason: 'Chill or refrigerate', re: /\b(?:chill|refrigerat|freez)/i },
  {
    reason: 'Let it rise or rest',
    re: /\b(?:let (?:it |the dough )?rise|proof|rest(?:s|ing)? for)\b/i
  },
  { reason: 'Thaw', re: /\b(?:thaw|defrost)/i },
  {
    reason: 'Bring water to a boil',
    re: /\bbring (?:a )?(?:large )?(?:pot of )?(?:salted )?water to (?:a )?boil/i
  },
  { reason: 'Overnight', re: /\bovernight\b/i }
];

export interface LeadTimeStep {
  step: number;
  reason: string;
  text: string;
}

export function leadTimeSteps(
  steps: ReadonlyArray<{ number: number; text: string }>
): LeadTimeStep[] {
  const out: LeadTimeStep[] = [];
  for (const s of steps) {
    const hit = LEAD_TIME.find((l) => l.re.test(s.text));
    if (hit) out.push({ step: s.number, reason: hit.reason, text: s.text });
  }
  return out;
}
