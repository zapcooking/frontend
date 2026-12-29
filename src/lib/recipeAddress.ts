import { sourceUrl } from '$lib/anonImport';
import {
  recipeTags,
  RECIPE_TAG_PREFIX_LEGACY,
  RECIPE_TAG_PREFIX_NEW,
  type recipeTagSimple
} from '$lib/consts';
import { formatCoordinate, newRecipeIdentifier, parseCoordinate } from '$lib/coordinate';

/**
 * Which address (`30023:pubkey:d`) a recipe is published at. Relays keep one recipe
 * per address, so publishing at one that's taken replaces what's there (#715).
 */

const KIND = 30023;
const SUFFIX_LENGTH = 8;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomSuffix(): string {
  let out = '';
  while (out.length < SUFFIX_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(SUFFIX_LENGTH * 2))) {
      // 252 is the last multiple of 36 that fits: past it, some letters would come up more.
      if (byte < 252 && out.length < SUFFIX_LENGTH) out += LETTERS[byte % LETTERS.length];
    }
  }
  return out;
}

/** The random part of a draft's id. Every copy of the draft has it, in any tab or on any device. */
const draftSuffix = (draftId: string) =>
  draftId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-10);

/**
 * The address to publish at: the one this recipe already has if it's the signed-in
 * cook's own, otherwise a new one no other recipe has. Keep the result and pass it
 * back next time, so publishing again replaces this recipe rather than adding another.
 *
 * @param draftId the draft it comes from: two copies of a draft that has no address
 *          yet then get the same one.
 */
export function recipeAddress(
  existing: string | undefined,
  pubkey: string,
  title: string,
  draftId = ''
): { address: string; identifier: string } {
  const own = recipeIdentifierOf(existing, pubkey);
  const identifier =
    own ??
    [newRecipeIdentifier(title.trim()), draftSuffix(draftId) || randomSuffix()]
      .filter(Boolean)
      .join('-');
  return { identifier, address: formatCoordinate({ kind: KIND, pubkey, identifier }) };
}

/** Was this address made for this draft, rather than kept from a recipe that was out already? */
export function isDraftsOwnAddress(address: string | undefined, draftId: string): boolean {
  const suffix = draftSuffix(draftId);
  const identifier = parseCoordinate(address)?.identifier ?? '';
  return !!suffix && (identifier === suffix || identifier.endsWith(`-${suffix}`));
}

/** The `d` of a recipe address, if it's this account's. */
export function recipeIdentifierOf(address: string | undefined, pubkey: string): string | null {
  const c = parseCoordinate(address);
  if (!c || c.kind !== KIND || !c.identifier) return null;
  return c.pubkey.toLowerCase() === pubkey.toLowerCase() ? c.identifier : null;
}

/** The `t` tag naming the recipe itself. Apps find it by comparing it to the `d` tag. */
export const recipeNameTag = (identifier: string): string[] => [
  't',
  `${RECIPE_TAG_PREFIX_NEW}-${identifier}`
];

const slug = (text: string) => text.toLowerCase().replaceAll(' ', '-');

/**
 * The categories on a published recipe, without the tag that names the recipe.
 *
 * That tag comes first and normally equals the `d` tag. On recipes whose title was
 * changed, or had a colon, it's the title instead.
 */
export function recipeCategories(tags: string[][]): recipeTagSimple[] {
  const value = (name: string) => tags.find((t) => t[0] === name)?.[1] ?? '';
  const identifier = value('d');
  const title = value('title');
  const names = [identifier, slug(title), newRecipeIdentifier(title)].filter(Boolean);

  const found = new Set<string>();
  for (const prefix of [`${RECIPE_TAG_PREFIX_NEW}-`, `${RECIPE_TAG_PREFIX_LEGACY}-`]) {
    const slugs = tags
      .filter((t) => t[0] === 't' && t[1]?.startsWith(prefix))
      .map((t) => t[1].slice(prefix.length))
      .filter(Boolean);
    // Only one is the name: a recipe called "Soup" can be in the category Soup.
    const name = names.includes(slugs[0]) ? 0 : slugs.indexOf(identifier);
    slugs.forEach((s, i) => i !== name && found.add(s));
  }
  return [...found].map(
    (s) => recipeTags.find((t) => slug(t.title) === s) ?? { title: s.replaceAll('-', ' ') }
  );
}

/** The page a recipe was imported from, if any. */
export const recipeSourceUrl = (tags: string[][]): string | undefined =>
  sourceUrl(tags.find((t) => t[0] === 'r')?.[1] ?? '') || undefined;

/** When a recipe first came out, if it says so: an edit keeps it. */
export function recipePublishedAt(tags: string[][]): number | undefined {
  const at = Number(tags.find((t) => t[0] === 'published_at')?.[1]);
  return Number.isInteger(at) && at > 0 ? at : undefined;
}
