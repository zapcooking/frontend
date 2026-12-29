/**
 * Recipe (NIP-23 kind 30023 `zapcooking`) bridge helpers for Monocomposer.
 *
 * Keeps full parity with `/create` and `/fork/[slug]`:
 * - Multi-photo gallery (up to 10 images) + NIP-92 `imeta` alt text + fork `sourceImetaTags` preservation
 * - 150+ normalized categories from `$lib/consts` (`recipeTags`)
 * - Structured ingredients & directions with multi-line paste splitting
 * - `otherSections` and `additionalMarkdown` round-trip preservation
 * - `sourceUrl` normalization + attribution
 * - `recipeAddress` + `recipeNameTag` + `RECIPE_TAG_PREFIX_NEW` tags
 */
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import {
  RECIPE_TAG_PREFIX_NEW,
  recipeTags,
  type recipeTagSimple
} from '$lib/consts';
import { sourceUrl as normalizeSourceUrl, withSourceAttribution } from '$lib/anonImport';
import {
  buildImetaTagWithAlt,
  imetaAltByUrl,
  imetaTagsByUrl,
  withImetaAlt
} from '$lib/feed/imeta';
import { formatCoordinate } from '$lib/coordinate';
import {
  recipeAddress,
  recipeCategories,
  recipeNameTag,
  recipePublishedAt,
  recipeSourceUrl
} from '$lib/recipeAddress';
import {
  createMarkdown,
  parseMarkdownForEditing,
  validateMarkdownTemplate,
  type OtherSection
} from '$lib/recipeValidator';
import type { RecipeDraft } from '$lib/draftStore';
import { openedUnchecked, type RecipeBasis } from '$lib/recipeBasis';

export const MAX_RECIPE_IMAGES = 10;

export interface RecipeEditorState {
  draftId: string | null;
  address?: string;
  /** True when loaded from `/fork/[slug]` — edits/forks publish without auto-saving a create draft unless requested. */
  isFork?: boolean;
  title: string;
  images: string[];
  imageAlts: Record<string, string>;
  /** Full NIP-92 imeta rows from a forked/edited event, keyed by image URL. */
  sourceImetaTags?: Map<string, string[]>;
  tags: recipeTagSimple[];
  summary: string;
  chefsnotes: string;
  preptime: string;
  cooktime: string;
  servings: string;
  ingredients: string[];
  directions: string[];
  additionalMarkdown: string;
  /** Parts of the edited recipe that the form has no field for; preserved verbatim on publish. */
  otherSections?: OtherSection[];
  sourceUrl: string;
  /** When the edited recipe first came out, in Unix seconds; preserved on own-recipe edits. */
  publishedAt?: number;
  /** What it's based on: see recipeBasis.ts. */
  basis?: RecipeBasis;
  /** Opened without being able to look for a newer version. */
  unchecked?: boolean;
}

export function createEmptyRecipeState(): RecipeEditorState {
  return {
    draftId: null,
    address: undefined,
    isFork: false,
    title: '',
    images: [],
    imageAlts: {},
    sourceImetaTags: undefined,
    tags: [],
    summary: '',
    chefsnotes: '',
    preptime: '',
    cooktime: '',
    servings: '',
    ingredients: [],
    directions: [],
    additionalMarkdown: '',
    otherSections: undefined,
    sourceUrl: '',
    publishedAt: undefined,
    basis: { isNew: true }
  };
}

export function recipeStateHasContent(state: RecipeEditorState): boolean {
  return Boolean(
    state.title.trim() ||
      state.images.length > 0 ||
      state.tags.length > 0 ||
      state.summary.trim() ||
      state.chefsnotes.trim() ||
      state.preptime.trim() ||
      state.cooktime.trim() ||
      state.servings.trim() ||
      state.ingredients.some((s) => s.trim()) ||
      state.directions.some((s) => s.trim()) ||
      state.additionalMarkdown.trim() ||
      state.sourceUrl.trim()
  );
}

const slugifyTag = (text: string) => text.trim().toLowerCase().replaceAll(' ', '-');

/** Normalize a typed category against the 150+ built-in `recipeTags` catalog (preserving emoji). */
export function normalizeRecipeTag(query: string): recipeTagSimple | null {
  const cleaned = query.trim().replace(/^#/, '');
  if (!cleaned) return null;
  const key = slugifyTag(cleaned);
  const matched = recipeTags.find((t) => slugifyTag(t.title) === key);
  return matched ? { ...matched } : { title: cleaned };
}

/** Filter the built-in 150+ recipe tags for autocomplete, excluding already-selected categories. */
export function filterRecipeTagSuggestions(
  query: string,
  selected: readonly recipeTagSimple[],
  limit = 12
): recipeTagSimple[] {
  const selectedKeys = new Set(selected.map((t) => slugifyTag(t.title)));
  const q = query.trim().toLowerCase();
  const matches: recipeTagSimple[] = [];
  for (const tag of recipeTags) {
    const key = slugifyTag(tag.title);
    if (selectedKeys.has(key)) continue;
    if (!q || tag.title.toLowerCase().includes(q) || key.includes(q.replaceAll(' ', '-'))) {
      matches.push(tag);
      if (matches.length >= limit) break;
    }
  }
  return matches;
}

/**
 * Split multi-line pasted text into clean list items, stripping leading bullets
 * (`-`, `*`, `•`) or step numbers (`1.`, `2)`).
 */
export function splitPastedLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[-*•·▪▸–—]\s+|\d+[.)]\s+)/, '')
        .trim()
    )
    .filter(Boolean);
}

export function formatRecipeBullets(items: readonly string[]): string {
  return items
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => `- ${s}\n`)
    .join('');
}

export function formatRecipeSteps(items: readonly string[]): string {
  return items
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s, idx) => `${idx + 1}. ${s}\n`)
    .join('');
}

export function buildRecipeMarkdown(state: RecipeEditorState): string {
  const ingredientsMd = formatRecipeBullets(state.ingredients);
  const directionsMd = formatRecipeSteps(state.directions);
  const normalizedSource = normalizeSourceUrl(state.sourceUrl || '');
  const extraMd = normalizedSource
    ? withSourceAttribution(state.additionalMarkdown, normalizedSource)
    : state.additionalMarkdown;
  return createMarkdown(
    state.chefsnotes,
    state.preptime,
    state.cooktime,
    state.servings,
    ingredientsMd,
    directionsMd,
    extraMd,
    state.otherSections
  );
}

export function buildRecipeEventTags(state: RecipeEditorState, identifier: string): string[][] {
  const tags: string[][] = [];
  tags.push(['d', identifier]);
  tags.push(['title', state.title.trim()]);

  const normalizedSource = normalizeSourceUrl(state.sourceUrl || '');
  if (normalizedSource) {
    tags.push(['r', normalizedSource]);
  }
  if (state.publishedAt) {
    tags.push(['published_at', String(state.publishedAt)]);
  }

  tags.push(['t', RECIPE_TAG_PREFIX_NEW]);
  tags.push(recipeNameTag(identifier));

  if (state.summary.trim()) {
    tags.push(['summary', state.summary.trim()]);
  }

  const images = state.images.map((u) => u.trim()).filter(Boolean);
  for (const img of images) {
    tags.push(['image', img]);
  }

  // NIP-92 imeta per image: reuse forked source imeta row when available
  // (preserving m, dim, blurhash, x, fallback) and only swap the alt slot.
  for (const img of images) {
    const alt = state.imageAlts[img]?.trim() || '';
    const sourceRow = state.sourceImetaTags?.get(img);
    if (sourceRow) {
      const updated = withImetaAlt(sourceRow, alt);
      if (updated.length > 2) tags.push(updated);
    } else if (alt) {
      tags.push(buildImetaTagWithAlt(img, alt));
    }
  }

  const seenCats = new Set<string>();
  for (const t of state.tags) {
    const clean = t.title?.trim();
    if (!clean) continue;
    const slug = `${RECIPE_TAG_PREFIX_NEW}-${clean.toLowerCase().replaceAll(' ', '-')}`;
    if (seenCats.has(slug)) continue;
    seenCats.add(slug);
    tags.push(['t', slug]);
  }

  return tags;
}

export function recipeStateFromDraft(draft: RecipeDraft, pubkey: string): RecipeEditorState {
  const addr = pubkey
    ? recipeAddress(draft.address, pubkey, draft.title, draft.id).address
    : draft.address;
  return {
    draftId: draft.id,
    address: addr,
    isFork: false,
    title: draft.title || '',
    images: Array.isArray(draft.images) ? [...draft.images] : [],
    imageAlts: { ...(draft.imageAlts || {}) },
    sourceImetaTags: undefined,
    tags: Array.isArray(draft.tags) ? draft.tags.map((t) => ({ ...t })) : [],
    summary: draft.summary || '',
    chefsnotes: draft.chefsnotes || '',
    preptime: draft.preptime || '',
    cooktime: draft.cooktime || '',
    servings: draft.servings || '',
    ingredients: Array.isArray(draft.ingredients) ? [...draft.ingredients] : [],
    directions: Array.isArray(draft.directions) ? [...draft.directions] : [],
    additionalMarkdown: draft.additionalMarkdown || '',
    otherSections: draft.otherSections ? [...draft.otherSections] : undefined,
    sourceUrl: normalizeSourceUrl(draft.sourceUrl || ''),
    publishedAt: draft.publishedAt,
    // Another account's recipe gets an address of its own, so it's a new one here.
    basis: draft.address && addr !== draft.address ? { isNew: true } : draft.basis,
    unchecked: openedUnchecked.has(draft.id)
  };
}

export function recipeDraftInputFromState(
  state: RecipeEditorState
): Omit<RecipeDraft, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    title: state.title,
    images: [...state.images],
    imageAlts: { ...state.imageAlts },
    tags: state.tags.map((t) => ({ ...t })),
    summary: state.summary,
    chefsnotes: state.chefsnotes,
    preptime: state.preptime,
    cooktime: state.cooktime,
    servings: state.servings,
    ingredients: [...state.ingredients],
    directions: [...state.directions],
    additionalMarkdown: state.additionalMarkdown,
    otherSections: state.otherSections,
    sourceUrl: normalizeSourceUrl(state.sourceUrl || '') || undefined,
    publishedAt: state.publishedAt,
    address: state.address,
    basis: state.basis
  };
}

export function recipeStateFromEvent(
  event: NDKEvent,
  viewerPubkey: string
): RecipeEditorState | { error: string } {
  const problem = validateMarkdownTemplate(event.content);
  if (typeof problem === 'string') {
    return { error: `Error loading event to fork, error message: ${problem}` };
  }

  const parsed = parseMarkdownForEditing(event.content, { keepEveryLine: true });
  const titleTag = event.tags.find((t) => t[0] === 'title')?.[1] || '';
  const summaryTag = event.tags.find((t) => t[0] === 'summary')?.[1] || '';
  const imageTags = event.tags.filter((t) => t[0] === 'image' && t[1]).map((t) => t[1]);
  // My own recipe keeps its first date, original link, and unrecognized sections. A copy is new.
  const own = event.pubkey === viewerPubkey;

  const address = formatCoordinate({
    kind: 30023,
    pubkey: event.pubkey,
    identifier: event.tagValue('d') ?? ''
  });

  return {
    draftId: null,
    address,
    isFork: true,
    title: titleTag,
    images: imageTags,
    imageAlts: Object.fromEntries(imetaAltByUrl(event)),
    sourceImetaTags: imetaTagsByUrl(event),
    tags: recipeCategories(event.tags),
    summary: summaryTag,
    chefsnotes: parsed.chefNotes || '',
    preptime: parsed.information?.prepTime || '',
    cooktime: parsed.information?.cookTime || '',
    servings: parsed.information?.servings || '',
    ingredients: parsed.ingredients ? [...parsed.ingredients] : [],
    directions: parsed.directions ? [...parsed.directions] : [],
    additionalMarkdown: parsed.additionalMarkdown || '',
    otherSections: own ? parsed.otherSections : undefined,
    sourceUrl: own ? (recipeSourceUrl(event.tags) ?? '') : '',
    publishedAt: own ? recipePublishedAt(event.tags) : undefined,
    basis: own ? { version: { id: event.id, at: event.created_at ?? 0 } } : { isNew: true }
  };
}
