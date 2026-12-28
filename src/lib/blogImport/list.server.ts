/**
 * The private list of recipes found on a cook's blog (D1, migration 0017). Staff load it after
 * running the reader by hand, and only its cook can open it, until it hasn't been opened for
 * 30 days. The cron worker then deletes it (workers/cron/index.js). What a cook has already
 * shared doesn't depend on it.
 */
import { siteOf } from '$lib/kitchenPage/blogAddress';
import { isOnBlog } from '$lib/kitchenPage/links';
import type { BlogRecipe, Reason } from './blogRecipe';
import { MAX_LISTED, type ListedRecipe } from './list';

export type ListDb = Pick<
  NonNullable<NonNullable<App.Platform['env']>['SCHEDULER_DB']>,
  'prepare' | 'batch'
>;

export const KEEP_SECONDS = 30 * 86400;
const seconds = () => Math.floor(Date.now() / 1000);

export interface BlogList {
  site: string;
  loadedAt: number;
  recipes: ListedRecipe[];
}

/** Replaces the account's list. All of it is saved, or none. */
export async function saveList(
  db: ListDb,
  pubkey: string,
  host: string,
  recipes: ListedRecipe[]
): Promise<void> {
  const now = seconds();
  await db.batch([
    db
      .prepare(
        `INSERT INTO blog_lists (pubkey, site, loaded_at, used_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (pubkey) DO UPDATE SET site = excluded.site,
           loaded_at = excluded.loaded_at, used_at = excluded.used_at`
      )
      .bind(pubkey, siteOf(host), now, now),
    db.prepare('DELETE FROM blog_list_recipes WHERE pubkey = ?').bind(pubkey),
    db
      .prepare(
        `INSERT INTO blog_list_recipes
           (pubkey, position, url, title, image, published_at, reasons, recipe)
         SELECT ?, key, value ->> 'url', value ->> 'title', value ->> 'image',
           value ->> 'publishedAt', value -> 'reasons', nullif(value -> 'recipe', 'null')
         FROM json_each(?)`
      )
      .bind(pubkey, JSON.stringify(recipes))
  ]);
}

/** The account's list, or null. Opening it starts the 30 days again. */
export async function openList(db: ListDb, pubkey: string): Promise<BlogList | null> {
  const now = seconds();
  // One that's due to be deleted is gone, even if the job hasn't run yet.
  const { meta } = await db
    .prepare('UPDATE blog_lists SET used_at = ? WHERE pubkey = ? AND used_at > ?')
    .bind(now, pubkey, now - KEEP_SECONDS)
    .run();
  if (!meta.changes) return null;
  const list = await db
    .prepare('SELECT site, loaded_at FROM blog_lists WHERE pubkey = ?')
    .bind(pubkey)
    .first<{ site: string; loaded_at: number }>();
  if (!list) return null;
  const { results } = await db
    .prepare(
      `SELECT url, title, image, published_at, reasons, recipe FROM blog_list_recipes
       WHERE pubkey = ? ORDER BY position`
    )
    .bind(pubkey)
    .all<{
      url: string;
      title: string;
      image: string;
      published_at: number | null;
      reasons: string;
      recipe: string | null;
    }>();
  return {
    site: list.site,
    loadedAt: list.loaded_at,
    recipes: results.map(({ published_at, reasons, recipe, ...rest }) => ({
      ...rest,
      publishedAt: published_at,
      reasons: JSON.parse(reasons) as Reason[],
      recipe: recipe ? (JSON.parse(recipe) as BlogRecipe) : null
    }))
  };
}

/** For the cook's Delete button, and for account deletion. */
export async function deleteList(db: ListDb, pubkey: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM blog_list_recipes WHERE pubkey = ?').bind(pubkey),
    db.prepare('DELETE FROM blog_lists WHERE pubkey = ?').bind(pubkey)
  ]);
}

/** For the cron worker. Recipes go with their list, and any without one go too. */
export async function deleteUnusedLists(db: ListDb, now: number): Promise<number> {
  const [lists] = await db.batch([
    db.prepare('DELETE FROM blog_lists WHERE used_at <= ?').bind(now - KEEP_SECONDS),
    db
      .prepare('DELETE FROM blog_list_recipes WHERE pubkey NOT IN (SELECT pubkey FROM blog_lists)')
      .bind()
  ]);
  return lists.meta.changes;
}

const text = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most;
const isEntry = (e: ListedRecipe | null): e is ListedRecipe =>
  !!e &&
  text(e.url, 2000) &&
  text(e.title, 1000) &&
  text(e.image, 2000) &&
  (e.publishedAt === null || Number.isInteger(e.publishedAt)) &&
  Array.isArray(e.reasons) &&
  e.reasons.every((r) => text(r, 40)) &&
  (e.recipe === null || (typeof e.recipe === 'object' && !Array.isArray(e.recipe)));

/**
 * What staff sent, or null when it isn't a list. Pages that aren't on the cook's connected
 * blog are left out and counted.
 */
export function checkedList(
  value: unknown,
  host: string
): { recipes: ListedRecipe[]; elsewhere: number } | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_LISTED * 2) return null;
  if (!value.every(isEntry)) return null;
  const recipes = value.filter((e) => isOnBlog(e.url, host));
  return { recipes, elsewhere: value.length - recipes.length };
}
