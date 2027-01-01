/**
 * Turns a blog's own structured data (schema.org/Recipe) into our recipe. The blogger's
 * words, amounts and order are kept. Nothing is guessed: whatever we can't be sure about is
 * a reason for a person to look.
 */
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { sourceUrl, withSourceAttribution } from '$lib/anonImport';
import { RECIPE_TAG_PREFIX_NEW } from '$lib/consts';
import { recipeSections } from '$lib/recipe/sections';
import { recipeNameTag } from '$lib/recipeAddress';
import {
  createMarkdown,
  parseMarkdownForEditing,
  validateMarkdownTemplate
} from '$lib/recipeValidator';
import { lineOf, linesOf, mayHideWords } from './text';

/** The name of a part, such as "For the sauce". */
export interface Part {
  list: 'ingredients' | 'directions';
  name: string;
  /** Place of its first ingredient or step. */
  before: number;
}

export interface BlogRecipe {
  title: string;
  summary: string;
  preptime: string;
  cooktime: string;
  servings: string;
  ingredients: string[];
  directions: string[];
  parts: Part[];
  /** At the blog's own address, or empty. */
  image: string;
  /** Unix seconds, or null when the blog doesn't say. */
  publishedAt: number | null;
  sourceUrl: string;
}

export type Reason =
  | 'no-title'
  | 'no-ingredients'
  | 'no-steps'
  | 'no-photo'
  /** Ask the blogger. */
  | 'no-date'
  /** It may have parts, such as "For the sauce", and we can't be sure where they start or end. */
  | 'parts'
  /** Something in the ingredients or steps isn't text we know how to read, or wasn't used. */
  | 'unreadable'
  /** The page has another recipe too, and both would have the same original link. */
  | 'several'
  /** Our reader wouldn't give back exactly what went in. */
  | 'changed';

export interface Imported {
  recipe: BlogRecipe;
  /** The text we'd publish. */
  content: string;
  /** Empty when it's ready. */
  reasons: Reason[];
}

type Json = Record<string, unknown>;
const isObject = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : x == null ? [] : [x]);
const isA = (node: unknown, type: string): boolean =>
  isObject(node) &&
  list(node['@type']).some((t) => String(t).replace(/^(https?:\/\/)?schema\.org\//, '') === type);

// ── The page ─────────────────────────────────────────────────────

type Element = DefaultTreeAdapterTypes.Element;

export interface BlogPage {
  /** Everything in the page's structured data, by the address it gives itself. */
  recipes: Json[];
  byId: Map<string, Json>;
  canonical: string;
  /** There's a recipe here, but we can't read it. */
  unreadable: boolean;
}

/** A line break inside a JSON string isn't allowed, but some blogs have them. */
function readJson(text: string): unknown {
  const json = text
    .trim()
    .replace(/^(<!--|\/\*\s*<!\[CDATA\[\s*\*\/)|(-->|\/\*\s*\]\]>\s*\*\/)$/g, '');
  try {
    return JSON.parse(json);
  } catch {
    // eslint-disable-next-line no-control-regex
    return JSON.parse(json.replace(/[\u0000-\u001f]+/g, ' '));
  }
}

export function readPage(html: string): BlogPage {
  const page: BlogPage = { recipes: [], byId: new Map(), canonical: '', unreadable: false };
  let microdata = false;
  const data: string[] = [];

  const left: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  for (let node = left.pop(); node; node = left.pop()) {
    if ('tagName' in node) {
      const el = node as Element;
      const attr = (name: string) => el.attrs.find((a) => a.name === name)?.value ?? '';
      if (el.tagName === 'script' && /^application\/ld\+json\b/i.test(attr('type').trim()))
        data.push(el.childNodes.map((c) => ('value' in c ? c.value : '')).join(''));
      else if (el.tagName === 'link' && /(^|\s)canonical(\s|$)/i.test(attr('rel')))
        page.canonical ||= attr('href').trim();
      else if (/schema\.org\/Recipe\s*$/.test(attr('itemtype'))) microdata = true;
    }
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) left.push(node.childNodes[i]);
  }

  const found: Json[] = [];
  const look = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(look);
    if (!isObject(x)) return;
    if (typeof x['@id'] === 'string' && Object.keys(x).length > 1) page.byId.set(x['@id'], x);
    if (isA(x, 'Recipe')) found.push(x);
    // Not everywhere: recipes a page only links to are in other places.
    look(x['@graph']);
    look(x.mainEntity);
  };
  for (const text of data) {
    try {
      look(readJson(text));
    } catch {
      if (/"Recipe"/.test(text)) page.unreadable = true;
    }
  }
  // Two plugins can describe the same recipe.
  const seen = new Set<string>();
  page.recipes = found.filter((r) => {
    const key = JSON.stringify([lineOf(r.name), list(r.recipeIngredient).map(lineOf)]);
    return !seen.has(key) && seen.add(key);
  });
  if (!page.recipes.length && microdata) page.unreadable = true;
  return page;
}

// ── Each part ────────────────────────────────────────────────────

/** "1 hr 20 min" from PT80M. Text that isn't a code is kept as it is. */
export function timeOf(value: unknown): string {
  const text = lineOf(Array.isArray(value) ? value[0] : value);
  const code = text.match(
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
  );
  if (!code) return /^P[\dTYMWDHS.]*$/i.test(text) ? '' : text;
  const [days, hours, minutes, seconds] = code.slice(1).map((n) => Number(n ?? 0));
  const total = Math.round(days * 86400 + hours * 3600 + minutes * 60 + seconds);
  return [
    [Math.floor(total / 86400), total >= 2 * 86400 ? 'days' : 'day'],
    [Math.floor((total % 86400) / 3600), 'hr'],
    [Math.floor((total % 3600) / 60), 'min'],
    [total % 60, 'sec']
  ]
    .filter(([n]) => n)
    .map((part) => part.join(' '))
    .join(' ');
}

/** Blogs often give both "8" and "8 servings". The one with words says more. */
function servingsOf(value: unknown): string {
  const all = list(value).map(lineOf).filter(Boolean);
  return all.find((s) => /[a-z]/i.test(s)) ?? all[0] ?? '';
}

const HAS_TIME = /T\d/;
const HAS_ZONE = /(Z|[+-]\d\d:?\d\d)$/i;

/** Null when it's missing, unreadable or in the future. Never today's date instead. */
export function dateOf(value: unknown, now = Date.now()): number | null {
  const text = lineOf(Array.isArray(value) ? value[0] : value);
  if (!/^\d{4}-\d\d-\d\d/.test(text)) return null;
  // Only a day: noon, so it's the same day nearly everywhere.
  const full = !HAS_TIME.test(text)
    ? `${text.slice(0, 10)}T12:00:00Z`
    : HAS_ZONE.test(text)
      ? text
      : `${text}Z`;
  const at = Date.parse(full);
  return at > 0 && at <= now ? Math.floor(at / 1000) : null;
}

const MAX_PHOTO_REFS = 200;
const MAX_PHOTOS = 50;

/** The largest photo given for the recipe. */
function photoOf(value: unknown, page: BlogPage, pageUrl: string): string {
  const photos: { url: string; size: number; base: string }[] = [];
  let visits = 0;
  const add = (x: unknown, depth = 0) => {
    if (visits >= MAX_PHOTO_REFS || photos.length >= MAX_PHOTOS) return;
    visits++;
    if (Array.isArray(x)) {
      for (const y of x) {
        if (visits >= MAX_PHOTO_REFS || photos.length >= MAX_PHOTOS) return;
        add(y, depth);
      }
      return;
    }
    let width = 0;
    let height = 0;
    let raw: unknown = x;
    if (isObject(x)) {
      const known = typeof x['@id'] === 'string' ? page.byId.get(x['@id']) : undefined;
      raw = x.url ?? x.contentUrl;
      if (!raw && known && known !== x && depth < 3) return add(known, depth + 1);
      if (Array.isArray(raw)) return add(raw, depth);
      width = parseInt(lineOf(x.width)) || 0;
      height = parseInt(lineOf(x.height)) || 0;
    }
    if (typeof raw !== 'string' || !raw.trim()) return;
    let url: URL;
    try {
      url = new URL(raw.trim().replace(/&amp;/g, '&'), pageUrl);
    } catch {
      return;
    }
    if (!/^https?:$/.test(url.protocol)) return;
    // WordPress adds the size to the name of every smaller copy.
    const named = url.pathname.match(/-(\d{2,5})x(\d{2,5})(?=\.\w+$)/);
    if (!width && named) [width, height] = [Number(named[1]), Number(named[2])];
    photos.push({
      url: url.href,
      size: width * (height || width),
      base: named ? url.pathname.replace(named[0], '') : url.pathname
    });
  };
  add(value);
  // With no size, it's the original if there are smaller copies of it.
  const sizedBases = new Set(photos.filter((p) => p.size).map((p) => p.base));
  for (const p of photos) if (!p.size && sizedBases.has(p.base)) p.size = Infinity;
  // The first one wins a tie, and when no sizes are known.
  return (
    photos.reduce<(typeof photos)[0] | null>(
      (best, p) => (!best || p.size > best.size ? p : best),
      null
    )?.url ?? ''
  );
}

const TRACKING =
  /^(utm_.*|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|igshid|igsh|mc_cid|mc_eid|_ga|_gl|epik|ref|ref_src|srsltid)$/i;
const plainHost = (url: URL) => url.hostname.replace(/^www\./, '');

/**
 * The page's preferred address without tracking. If that's on another website, or is the
 * homepage, it's the address we read.
 */
export function originalUrl(pageUrl: string, canonical: string): string {
  const page = new URL(pageUrl);
  let best = page;
  try {
    const preferred = new URL(canonical || pageUrl, pageUrl);
    if (
      /^https?:$/.test(preferred.protocol) &&
      plainHost(preferred) === plainHost(page) &&
      (preferred.pathname !== '/' || preferred.search || page.pathname === '/')
    )
      best = preferred;
  } catch {
    // Not an address.
  }
  for (const name of [...best.searchParams.keys()])
    if (TRACKING.test(name)) best.searchParams.delete(name);
  return sourceUrl(best.href);
}

interface Lines {
  lines: string[];
  unreadable: boolean;
}

function ingredientsOf(value: unknown): Lines {
  const out: Lines = { lines: [], unreadable: false };
  const given = list(value);
  for (const item of given) {
    const text = isObject(item) ? (item.text ?? item.name) : item;
    const lines = linesOf(text);
    if (!lines.length && isObject(item)) out.unreadable = true;
    // All of them in one block: a line each. Otherwise a break inside one is just a space.
    out.lines.push(...(given.length === 1 ? lines : lines.length ? [lines.join(' ')] : []));
  }
  return out;
}

/** Some plugins repeat the step, or its start, as its name. "Step 2" isn't a name either. */
function withName(name: string, text: string): string {
  if (!text) return name;
  const start = name.replace(/(\.{3}|…)$/, '').trim();
  if (!start || text.toLowerCase().startsWith(start.toLowerCase())) return text;
  if (/^step\s*\d+[.:)]?$/i.test(name)) return text;
  return /[.!?:]$/.test(name) ? `${name} ${text}` : `${name}: ${text}`;
}

function directionsOf(value: unknown): Lines & { parts: Part[]; unclear: boolean } {
  const out = { lines: [] as string[], parts: [] as Part[], unclear: false, unreadable: false };
  const ends: number[] = [];
  /** Each item is a step. Its lines are only separate steps when it's all there is. */
  const steps: string[][] = [];
  const add = (x: unknown) => {
    if (x == null) return;
    if (Array.isArray(x)) return x.forEach(add);
    if (!isObject(x)) {
      const lines = linesOf(x);
      if (lines.length) steps.push(lines);
      return;
    }
    const name = lineOf(x.name ?? x.headline);
    if (isA(x, 'HowToSection') || (!isA(x, 'HowToStep') && x.itemListElement && !x.text)) {
      const at = out.parts.length;
      if (name) out.parts.push({ list: 'directions', name, before: steps.length });
      add(x.itemListElement ?? x.steps ?? x.text);
      ends[at] = steps.length;
      return;
    }
    const parts = list(x.itemListElement).flatMap((part) =>
      isObject(part) ? linesOf(part.text ?? part.name) : linesOf(part)
    );
    const lines = linesOf(x.text);
    if (!lines.length) lines.push(...parts);
    const first = withName(name, lines[0] ?? '');
    if (first) steps.push([first, ...lines.slice(1)]);
    else out.unreadable = true;
  };
  add(value);
  // Each part must have steps, and end where the next one starts: our format can't say that
  // a part is over, so the steps after it would look like they're in it.
  out.unclear = out.parts.some(
    ({ before }, i) => ends[i] === before || ends[i] !== (out.parts[i + 1]?.before ?? steps.length)
  );
  out.lines = steps.length === 1 ? steps[0] : steps.map((lines) => lines.join(' '));

  // Numbers the blogger typed, but only when they're exactly the ones we'd add, or start
  // again at 1 in each part.
  const typed = out.lines.map((s) => s.match(/^(?:step\s*)?(\d+)\s*[.:)]\s+(?=\S)/i));
  const startOf = (i: number) =>
    out.parts.reduce((start, { before }) => (before <= i ? before : start), 0);
  const are = (number: (i: number) => number) =>
    typed.every((m, i) => m && Number(m[1]) === number(i));
  if (typed.length && (are((i) => i + 1) || are((i) => i - startOf(i) + 1)))
    out.lines = out.lines.map((s, i) => s.slice(typed[i]![0].length));
  return out;
}

/** These don't have words for the recipe. */
const NOT_WORDS =
  /^(@.*|id|identifier|url|image|thumbnail|thumbnailUrl|video|position|inLanguage)$/;

/** Every text in a part of the data, wherever it is. */
function textsIn(x: unknown): string[] {
  if (typeof x === 'string') return [x];
  if (Array.isArray(x)) return x.flatMap(textsIn);
  if (!isObject(x)) return [];
  return Object.entries(x).flatMap(([key, value]) => (NOT_WORDS.test(key) ? [] : textsIn(value)));
}

const letters = (line: string) => line.toLowerCase().replace(/\s+/g, '');

/**
 * The blog's data has words that aren't in our lines. It compares the data itself, not what
 * was read from it, so it also notices the shapes we don't know.
 */
function leavesOut(data: unknown, lines: string[]): boolean {
  const ours = lines.map(letters).join('\n');
  return textsIn(data).some(
    (text) =>
      mayHideWords(text) ||
      linesOf(text).some((line) => {
        // What withName() leaves out, and numbers that were typed in.
        if (/^step\s*\d+[.:)]?$/i.test(line)) return false;
        const words = line.replace(/^(?:step\s*)?\d+\s*[.:)]\s+/i, '').replace(/(\.{3}|…)$/, '');
        return !ours.includes(letters(line)) && !ours.includes(letters(words));
      })
  );
}

/** "For the sauce:" among the ingredients or steps. */
const looksLikeName = (line: string) => line.length <= 60 && line.endsWith(':');
/** A heading, or bold words alone on a line, in the blog's own HTML. */
const HEADING_TAG = /(<|&lt;)h[1-6]\b|(^|["\n>]|\\n)\s*<(b|strong)>[^<]*<\/\3>:?\s*(["<]|\\n)/i;

// ── All of it ────────────────────────────────────────────────────

/** The lines of a list, with each name on its own line above the first one of its part. */
function linesWithNames(
  r: BlogRecipe,
  list: Part['list'],
  line = (text: string, _i: number) => text
) {
  return r[list].flatMap((text, i) => [
    ...r.parts.filter((p) => p.list === list && p.before === i).map((p) => `### ${p.name}`),
    line(text, i)
  ]);
}

const asText = (lines: string[]) => lines.map((line) => `${line}\n`).join('');

export const blogRecipeText = (r: BlogRecipe): string =>
  createMarkdown(
    '',
    r.preptime,
    r.cooktime,
    r.servings,
    asText(linesWithNames(r, 'ingredients', (text) => `- ${text}`)),
    asText(linesWithNames(r, 'directions', (text, i) => `${i + 1}. ${text}`)),
    withSourceAttribution('', r.sourceUrl)
  );

/** Our readers give back exactly what went in: the recipe page's, the check that it's a recipe
 * at all, and the edit forms'. */
export function readsBack(r: BlogRecipe, content: string): boolean {
  // Our format takes these for headings.
  if ([...r.ingredients, ...r.directions].some((line) => /^#{3,6} /.test(line))) return false;
  const page = validateMarkdownTemplate(content);
  if (typeof page === 'string') return false;
  const link = withSourceAttribution('', r.sourceUrl);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const ingredients = linesWithNames(r, 'ingredients');
  const directions = linesWithNames(r, 'directions');
  const shown = recipeSections(content);
  const withName = (name: string | undefined, lines: string[]) =>
    name === undefined ? lines : [`### ${name}`, ...lines];
  if (
    !same(
      shown.ingredientParts.flatMap((p) => withName(p.name, p.items)),
      ingredients
    ) ||
    !same(
      shown.directions.flatMap((p) =>
        withName(
          p.name,
          p.steps.map((step) => step.text)
        )
      ),
      directions
    )
  )
    return false;
  const edited = parseMarkdownForEditing(content, { keepEveryLine: true });
  // The check that it's a recipe doesn't look at names among the ingredients.
  if (!same(page.ingredients, r.ingredients) || !same(edited.ingredients, ingredients))
    return false;
  return [page, edited].every(
    (read) =>
      same(read.directions, directions) &&
      read.information?.prepTime === r.preptime &&
      read.information.cookTime === r.cooktime &&
      read.information.servings === r.servings &&
      read.additionalMarkdown === link &&
      !read.otherSections
  );
}

/** What we'd publish for it, apart from categories and the app's own tag. Not signed. */
export function blogRecipeTags(r: BlogRecipe, identifier: string): string[][] {
  return [
    ['d', identifier],
    ['title', r.title],
    ['r', r.sourceUrl],
    ['t', RECIPE_TAG_PREFIX_NEW],
    recipeNameTag(identifier),
    ...(r.summary ? [['summary', r.summary]] : []),
    ...(r.image ? [['image', r.image]] : []),
    ...(r.publishedAt ? [['published_at', String(r.publishedAt)]] : [])
  ];
}

/** Every recipe on a page. `sitemapDate` is used only when the recipe has no date. */
export function importPage(
  page: BlogPage,
  pageUrl: string,
  { sitemapDate, now = Date.now() }: { sitemapDate?: string; now?: number } = {}
): Imported[] {
  return page.recipes.map((node) => {
    const ingredients = ingredientsOf(node.recipeIngredient ?? node.ingredients);
    const directions = directionsOf(node.recipeInstructions);
    const recipe: BlogRecipe = {
      title: lineOf(node.name),
      summary: lineOf(node.description),
      preptime: timeOf(node.prepTime),
      cooktime: timeOf(node.cookTime),
      servings: servingsOf(node.recipeYield),
      ingredients: ingredients.lines,
      directions: directions.lines,
      parts: directions.parts,
      image: photoOf(node.image, page, pageUrl),
      publishedAt: dateOf(node.datePublished, now) ?? dateOf(sitemapDate, now),
      sourceUrl: originalUrl(pageUrl, page.canonical)
    };
    const content = blogRecipeText(recipe);
    const reasons: Reason[] = [];
    const because = (reason: Reason, is: boolean) => is && reasons.push(reason);
    because('no-title', !recipe.title);
    because('no-ingredients', !recipe.ingredients.length);
    because('no-steps', !recipe.directions.length);
    because('no-photo', !recipe.image);
    because('no-date', !recipe.publishedAt);
    because(
      'parts',
      directions.unclear ||
        [...recipe.ingredients, ...recipe.directions].some(looksLikeName) ||
        HEADING_TAG.test(
          JSON.stringify([node.recipeIngredient ?? node.ingredients, node.recipeInstructions])
        )
    );
    because(
      'unreadable',
      ingredients.unreadable ||
        directions.unreadable ||
        leavesOut(node.recipeIngredient ?? node.ingredients, recipe.ingredients) ||
        leavesOut(node.recipeInstructions, [
          ...recipe.directions,
          ...recipe.parts.map((part) => part.name)
        ]) ||
        [node.name, node.description, ...list(node.recipeYield)].some(mayHideWords)
    );
    because('several', page.recipes.length > 1);
    because(
      'changed',
      recipe.ingredients.length > 0 && recipe.directions.length > 0 && !readsBack(recipe, content)
    );
    return { recipe, content, reasons };
  });
}
