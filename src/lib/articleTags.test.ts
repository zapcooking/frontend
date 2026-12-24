import { describe, expect, it } from 'vitest';
import { articleTagsToPublish, isRecipeOnlyTag } from './articleTags';
import { isTaggedRecipe, RECIPE_TAGS } from './consts';

describe('the tags an article is published with', () => {
  it('leaves out both recipe tags, however they were written', () => {
    const typed = ['zapcooking', 'nostrcooking', 'Zap Cooking', '#zapcooking', ' NostrCooking '];
    expect(typed.every(isRecipeOnlyTag)).toBe(true);
    expect(articleTagsToPublish(['bread', ...typed, 'soup'])).toEqual(['bread', 'soup']);
  });
  it('so the article never counts as a recipe', () => {
    const tags = articleTagsToPublish(['zapreads', ...RECIPE_TAGS]).map((t) => ['t', t]);
    expect(isTaggedRecipe({ kind: 30023, tags })).toBe(false);
  });
  it('keeps other tags, also ones that only contain a recipe tag', () => {
    const tags = ['zapcooking-news', 'cooking', 'my-zapcooking', 'zap'];
    expect(articleTagsToPublish(tags)).toEqual(tags);
  });
  it('a left-out tag takes none of the 20 places', () => {
    const own = Array.from({ length: 21 }, (_, i) => `tag${i}`);
    expect(articleTagsToPublish(['zapcooking', ...own])).toEqual(own.slice(0, 20));
  });
  it('drops empty and repeated tags', () => {
    expect(articleTagsToPublish(['Soup', '#soup', '!!', ''])).toEqual(['soup']);
  });
});
