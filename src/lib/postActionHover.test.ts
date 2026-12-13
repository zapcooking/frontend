import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('unified post action button hover treatment', () => {
  it('defines a surface-independent .post-action-btn hover rule in app.css', () => {
    const css = readFileSync('src/app.css', 'utf8');
    expect(css).toContain('.post-action-btn {');
    expect(css).toContain('.post-action-btn:empty {');
    expect(css).toContain('color-mix(in srgb, var(--color-text-primary)');
  });

  it('uses .post-action-btn across all post action bars without hover:bg-amber-50', () => {
    for (const file of [
      'src/components/NoteActionBar.svelte',
      'src/components/FoodstrFeedOptimized.svelte',
      'src/components/FreshPostCard.svelte',
      'src/components/RecipePackCard.svelte',
      'src/components/Recipe/Recipe.svelte'
    ]) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).toContain('post-action-btn');
      expect(source, file).not.toContain('hover:bg-amber-50');
    }
  });

  it('removes dead hover:bg-input classes from inner note/recipe action controls', () => {
    for (const file of [
      'src/components/NoteTotalComments.svelte',
      'src/components/NoteTotalZaps.svelte',
      'src/components/NoteRepost.svelte',
      'src/components/NoteBookmark.svelte',
      'src/components/Reactions/ReactionTrigger.svelte',
      'src/components/Recipe/TotalComments.svelte',
      'src/components/Recipe/TotalZaps.svelte'
    ]) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toContain('hover:bg-input');
    }
  });
});
