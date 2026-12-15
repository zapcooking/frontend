/**
 * Schema.org `@type: Recipe` JSON-LD generator for `/recipe/[slug]` pages.
 *
 * Extracts structured title, summary, images, ingredients, instructions,
 * prep/cook times, servings, tags, and publish date from NIP-23/30023 recipe
 * events so search engines and recipe aggregators can index Zap Cooking recipes.
 */

import { extractRecipeDetails, parseMarkdownForEditing } from '$lib/parser';

export interface JsonLdRecipeEvent {
  content: string;
  created_at?: number;
  pubkey?: string;
  tags: string[][];
}

/**
 * Convert human-readable duration strings like "30 mins", "1 hour 15 min",
 * "45m", or "2h" into ISO 8601 duration strings (`PT30M`, `PT1H15M`).
 * Returns undefined when no duration can be parsed.
 */
export function toIso8601Duration(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;

  let hours = 0;
  let minutes = 0;

  const hMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/);
  if (hMatch) hours = Math.round(parseFloat(hMatch[1]));

  const mMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/);
  if (mMatch) minutes = Math.round(parseFloat(mMatch[1]));

  // Bare number (e.g. "25") defaults to minutes
  if (!hMatch && !mMatch) {
    const bare = s.match(/^(\d+)$/);
    if (bare) minutes = parseInt(bare[1], 10);
  }

  if (hours <= 0 && minutes <= 0) return undefined;
  return `PT${hours > 0 ? `${hours}H` : ''}${minutes > 0 ? `${minutes}M` : ''}`;
}

export function buildRecipeJsonLd(
  event: JsonLdRecipeEvent | null | undefined,
  options: { url: string; authorName?: string }
): Record<string, unknown> | null {
  if (!event) return null;

  const title =
    event.tags.find((t) => t[0] === 'title')?.[1]?.trim() ||
    event.tags.find((t) => t[0] === 'd')?.[1]?.trim();
  if (!title) return null;

  const summary = event.tags.find((t) => t[0] === 'summary')?.[1]?.trim();
  const images = event.tags
    .filter((t) => t[0] === 'image' && t[1]?.startsWith('http'))
    .map((t) => t[1]);
  const keywords = event.tags
    .filter((t) => t[0] === 't' && t[1] && !t[1].startsWith('nostrcooking'))
    .map((t) => t[1].trim())
    .filter(Boolean);

  const parsed = parseMarkdownForEditing(event.content || '');
  const details = extractRecipeDetails(event.content || '');

  const ingredients = parsed.ingredients.filter((i) => i.trim().length > 0);
  const instructions = parsed.directions
    .filter((d) => d.trim().length > 0)
    .map((text, idx) => ({
      '@type': 'HowToStep',
      position: idx + 1,
      text: text.trim()
    }));

  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: title,
    url: options.url
  };

  if (summary) ld.description = summary;
  else if (parsed.chefNotes) ld.description = parsed.chefNotes.slice(0, 300);

  if (images.length === 1) ld.image = images[0];
  else if (images.length > 1) ld.image = images;

  if (options.authorName) {
    ld.author = {
      '@type': 'Person',
      name: options.authorName
    };
  }

  if (typeof event.created_at === 'number' && event.created_at > 0) {
    ld.datePublished = new Date(event.created_at * 1000).toISOString();
  }

  const prepIso = toIso8601Duration(details.prepTime || parsed.information?.prepTime);
  const cookIso = toIso8601Duration(details.cookTime || parsed.information?.cookTime);
  if (prepIso) ld.prepTime = prepIso;
  if (cookIso) ld.cookTime = cookIso;

  const servings = details.servings || parsed.information?.servings;
  if (servings) ld.recipeYield = servings;

  if (keywords.length > 0) ld.keywords = keywords.join(', ');
  if (ingredients.length > 0) ld.recipeIngredient = ingredients;
  if (instructions.length > 0) ld.recipeInstructions = instructions;

  return ld;
}

/**
 * Serialize JSON-LD safely for embedding inside a `<script type="application/ld+json">` tag.
 * Escapes `<` to `\u003c` so user-authored strings can never break out of the script element.
 */
export function serializeJsonLdScript(data: Record<string, unknown>): string {
  const safeJson = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">${safeJson}</script>`;
}
