/**
 * What an upload (or an AI description) brings back belongs to the draft it was
 * started in, not to whichever draft is on screen when it arrives. By then the
 * writer may have opened another draft, or closed the composer.
 *
 * Every mounted composer registers its article and recipe forms here. A result
 * is applied to each open form holding that draft, else to the saved draft.
 */
import { get } from 'svelte/store';
import { draftOwner } from '$lib/draftOwner';
import {
  draftSyncState as recipeDraftSyncState,
  getDraftWithSyncState as getRecipeDraft,
  saveDraft as saveRecipeDraft
} from '$lib/draftStore';
import type { ArticleDraft } from '$lib/articleEditor';
import {
  drafts as articleDrafts,
  saveDraft as saveArticleDraft
} from '../../components/reads/articleDraftStore';
import {
  recipeDraftInputFromState,
  recipeStateFromDraft,
  type RecipeEditorState
} from './recipeBridge';
import { stripArticleUploadingPlaceholders } from './readBridge';

/** The parts of an article an upload can change. */
export interface ArticleParts {
  id: string;
  body: string;
  cover: string;
  coverAlts: Record<string, string>;
}

export interface OpenForms {
  owner: string;
  article(): ArticleParts;
  recipe(): RecipeEditorState;
  /** The form was changed from here: draw it and save it. */
  articleChanged(): void;
  recipeChanged(): void;
}

const openForms = new Set<OpenForms>();

export function registerOpenForms(forms: OpenForms): () => void {
  openForms.add(forms);
  return () => openForms.delete(forms);
}

/** Articles that have been saved. One of these that isn't there was deleted. */
const savedArticles = new Set<string>();
articleDrafts.subscribe((all) => all.forEach((d) => savedArticles.add(d.id)));

/** Change one article, wherever it is now. False if it is gone. `unsaved` is the
 *  article as it was, if it had not been saved yet when the work was started. */
export function patchArticle(
  owner: string,
  id: string,
  change: (article: ArticleParts) => void,
  unsaved?: ArticleDraft
): boolean {
  let open = false;
  for (const forms of [...openForms]) {
    const article = forms.article();
    if (forms.owner !== owner || article.id !== id) continue;
    change(article);
    forms.articleChanged();
    open = true;
  }
  if (open) return true;
  if (get(draftOwner) !== owner) return false;
  const stored = get(articleDrafts).find((d) => d.id === id) ?? (savedArticles.has(id) ? undefined : unsaved);
  if (!stored) return false;
  const parts: ArticleParts = {
    id,
    body: stored.content || '',
    cover: stored.coverImage || '',
    coverAlts: { ...(stored.coverAlts || {}) }
  };
  change(parts);
  saveArticleDraft(
    {
      ...stored,
      content: parts.body,
      coverImage: parts.cover,
      coverAlts: Object.keys(parts.coverAlts).length ? parts.coverAlts : undefined
    },
    Boolean(owner) && stored !== unsaved && !stored.localOnly
  );
  return true;
}

/** Change one recipe, wherever it is now. `form` is the state the work was started
 *  on: a recipe has no draft id until its first save. False if it is gone. */
export function patchRecipe(
  owner: string,
  form: RecipeEditorState,
  change: (recipe: RecipeEditorState) => void
): boolean {
  let open = false;
  for (const forms of [...openForms]) {
    const recipe = forms.recipe();
    const same =
      recipe === form ||
      (forms.owner === owner && Boolean(form.draftId) && recipe.draftId === form.draftId);
    if (!same) continue;
    change(recipe);
    forms.recipeChanged();
    open = true;
  }
  if (open) return true;
  // An edit of a published recipe has no draft to go to.
  if (form.isFork || get(draftOwner) !== owner) return false;
  if (!form.draftId) {
    // Left before anything was saved: what arrives is the first thing in it.
    change(form);
    form.draftId = saveRecipeDraft(recipeDraftInputFromState(form), undefined, false).draftId || null;
    return Boolean(form.draftId);
  }
  const stored = getRecipeDraft(form.draftId);
  if (!stored) return false;
  const next = recipeStateFromDraft(stored, owner);
  change(next);
  saveRecipeDraft(
    recipeDraftInputFromState(next),
    form.draftId,
    stored.syncStatus !== 'local' && get(recipeDraftSyncState).syncAvailable
  );
  return true;
}

/** Placeholders of article pictures still on their way up, in any composer. */
const articleUploads = new Set<string>();

export function beginArticleUpload(fileName: string): string {
  const name = (fileName || 'image').replace(/[[\]()\r\n]/g, '');
  let token = `![Uploading ${name}…]()`;
  // Two files of one name (pasted screenshots) each need their own.
  for (let n = 2; articleUploads.has(token); n++) token = `![Uploading ${name} ${n}…]()`;
  articleUploads.add(token);
  return token;
}

/** Put the picture where its placeholder is, or take the placeholder out. */
export function finishArticleUpload(
  owner: string,
  id: string,
  token: string,
  url: string | null
): boolean {
  articleUploads.delete(token);
  return patchArticle(owner, id, (article) => {
    article.body = url
      ? article.body.replace(token, () => `![](${url})`)
      : dropDeadPlaceholders(article.body);
  });
}

export const hasArticleUpload = (body: string): boolean =>
  [...articleUploads].some((token) => body.includes(token));

/** Without the placeholders no upload will ever fill (the page was reloaded, or it failed). */
export const dropDeadPlaceholders = (body: string): string =>
  stripArticleUploadingPlaceholders(body, articleUploads);

/** Change a text box from outside, leaving the caret in the words it was in. */
export function setTextKeepingCaret(el: HTMLTextAreaElement, next: string): void {
  const old = el.value;
  if (old === next) return;
  const shortest = Math.min(old.length, next.length);
  let head = 0;
  while (head < shortest && old[head] === next[head]) head++;
  let tail = 0;
  while (tail < shortest - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const oldEnd = old.length - tail;
  const newEnd = next.length - tail;
  const moved = (at: number) => (at <= head ? at : at >= oldEnd ? at + newEnd - oldEnd : newEnd);
  const start = moved(el.selectionStart ?? old.length);
  const end = moved(el.selectionEnd ?? old.length);
  el.value = next;
  el.setSelectionRange(start, end);
}
