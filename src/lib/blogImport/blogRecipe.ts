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
import { lineOf, linesOf } from './text';

export interface BlogRecipe {
  title: string;
  summary: string;
  preptime: string;
  cooktime: string;
  servings: string;
  ingredients: string[];
  directions: string[];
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
  /** It has parts, such as "For the sauce". Recipes can't show their names yet. */
  | 'groups'
  /** Something in the ingredients or steps isn't text we know how to read. */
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
  /** Names of parts. `before` is the place of the ingredient or step that follows. */
  groups: { list: 'ingredients' | 'directions'; name: string; before: number }[];
}

type Json = Record<string, unknown>;
const isObject = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : x == null ? [] : [x]);
const isA = (node: unknown, type: string): node is Json =>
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

/** The largest photo given for the recipe. */
function photoOf(value: unknown, page: BlogPage, pageUrl: string): string {
  const photos: { url: string; size: number; base: string }[] = [];
  const add = (x: unknown, depth = 0) => {
    if (Array.isArray(x)) return x.forEach((y) => add(y, depth));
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
  for (const p of photos)
    if (!p.size && photos.some((o) => o.size && o.base === p.base)) p.size = Infinity;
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
  groups: { name: string; before: number }[];
  unreadable: boolean;
}

function ingredientsOf(value: unknown): Lines {
  const out: Lines = { lines: [], groups: [], unreadable: false };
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

function directionsOf(value: unknown): Lines {
  const out: Lines = { lines: [], groups: [], unreadable: false };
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
      if (name) out.groups.push({ name, before: steps.length });
      return add(x.itemListElement ?? x.steps ?? x.text);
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
  out.lines = steps.length === 1 ? steps[0] : steps.map((lines) => lines.join(' '));

  // Numbers the blogger typed, but only when they're exactly the ones we'd add.
  const typed = out.lines.map((s) => s.match(/^(?:step\s*)?(\d+)\s*[.:)]\s+(?=\S)/i));
  if (typed.length && typed.every((m, i) => m && Number(m[1]) === i + 1))
    out.lines = out.lines.map((s, i) => s.slice(typed[i]![0].length));
  return out;
}

/** "For the sauce:" among the ingredients or steps. */
const looksLikeName = (line: string) => line.length <= 60 && line.endsWith(':');

// ── All of it ────────────────────────────────────────────────────

const ingredientText = (r: BlogRecipe) => r.ingredients.map((i) => `- ${i}\n`).join('');
const directionText = (r: BlogRecipe) => r.directions.map((s, i) => `${i + 1}. ${s}\n`).join('');

export const blogRecipeText = (r: BlogRecipe): string =>
  createMarkdown(
    '',
    r.preptime,
    r.cooktime,
    r.servings,
    ingredientText(r),
    directionText(r),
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
  const shown = recipeSections(content);
  const steps = shown.directions.flatMap((p) => p.steps.map((step) => step.text));
  if (!same(shown.ingredients, r.ingredients) || !same(steps, r.directions)) return false;
  return [page, parseMarkdownForEditing(content, { keepEveryLine: true })].every(
    (read) =>
      same(read.ingredients, r.ingredients) &&
      same(read.directions, r.directions) &&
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
      image: photoOf(node.image, page, pageUrl),
      publishedAt: dateOf(node.datePublished, now) ?? dateOf(sitemapDate, now),
      sourceUrl: originalUrl(pageUrl, page.canonical)
    };
    const content = blogRecipeText(recipe);
    const groups = [
      ...ingredients.groups.map((g) => ({ list: 'ingredients' as const, ...g })),
      ...directions.groups.map((g) => ({ list: 'directions' as const, ...g }))
    ];
    const reasons: Reason[] = [];
    const because = (reason: Reason, is: boolean) => is && reasons.push(reason);
    because('no-title', !recipe.title);
    because('no-ingredients', !recipe.ingredients.length);
    because('no-steps', !recipe.directions.length);
    because('no-photo', !recipe.image);
    because('no-date', !recipe.publishedAt);
    because(
      'groups',
      groups.length > 0 || [...recipe.ingredients, ...recipe.directions].some(looksLikeName)
    );
    because('unreadable', ingredients.unreadable || directions.unreadable);
    because('several', page.recipes.length > 1);
    because(
      'changed',
      recipe.ingredients.length > 0 && recipe.directions.length > 0 && !readsBack(recipe, content)
    );
    return { recipe, content, reasons, groups };
  });
}
