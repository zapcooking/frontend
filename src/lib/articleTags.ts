import { RECIPE_TAGS } from '$lib/consts';

export const MAX_ARTICLE_TAGS = 20;

/** A tag as it is published: "#Zap Cooking" becomes "zapcooking". */
export function cleanArticleTag(tag: string): string {
  return tag
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .substring(0, 50);
}

/** Would this tag make the article show up as a recipe? See isTaggedRecipe. */
export function isRecipeOnlyTag(tag: string): boolean {
  return RECIPE_TAGS.includes(cleanArticleTag(tag));
}

/**
 * The writer's tags as an article carries them. Recipe tags are left out, also
 * from drafts saved with one, and before the limit so they don't take a place.
 */
export function articleTagsToPublish(tags: string[]): string[] {
  const clean = tags.map(cleanArticleTag).filter((tag) => tag && !isRecipeOnlyTag(tag));
  return [...new Set(clean)].slice(0, MAX_ARTICLE_TAGS);
}
