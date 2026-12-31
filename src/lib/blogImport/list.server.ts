/**
 * The private list of recipes found on a cook's blog (D1, migration 0018). Staff load it after
 * running the reader by hand, and only its cook can open it, until it hasn't been opened for
 * 30 days. The cron worker then deletes it (workers/cron/index.js). What a cook has already
 * shared doesn't depend on it.
 */
import { siteOf } from '$lib/kitchenPage/site';
import { isOnBlog } from '$lib/kitchenPage/links';
import type { Reason } from './blogRecipe';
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
           (pubkey, position, url, title, image, published_at, reasons)
         SELECT ?, key, value ->> 'url', value ->> 'title', value ->> 'image',
           value ->> 'publishedAt', value -> 'reasons'
         FROM json_each(?)`
      )
      .bind(pubkey, JSON.stringify(recipes))
  ]);
}

/**
 * The account's list, for the blog that's connected to it now. Only a list that's really shown
 * starts its 30 days again.
 */
export async function openList(
  db: ListDb,
  pubkey: string,
  host: string | null
): Promise<BlogList | 'none' | 'disconnected'> {
  const now = seconds();
  // One that's due to be deleted is gone, even if the job hasn't run yet.
  const list = await db
    .prepare('SELECT site, loaded_at FROM blog_lists WHERE pubkey = ? AND used_at > ?')
    .bind(pubkey, now - KEEP_SECONDS)
    .first<{ site: string; loaded_at: number }>();
  if (!list) return 'none';
  if (!host || siteOf(host) !== list.site) return 'disconnected';
  const { results } = await db
    .prepare(
      `SELECT url, title, image, published_at, reasons FROM blog_list_recipes
       WHERE pubkey = ? ORDER BY position`
    )
    .bind(pubkey)
    .all<{
      url: string;
      title: string;
      image: string;
      published_at: number | null;
      reasons: string;
    }>();
  await db.prepare('UPDATE blog_lists SET used_at = ? WHERE pubkey = ?').bind(now, pubkey).run();
  return {
    site: list.site,
    loadedAt: list.loaded_at,
    recipes: results.map(({ published_at, reasons, ...rest }) => ({
      ...rest,
      publishedAt: published_at,
      reasons: JSON.parse(reasons) as Reason[]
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

const MAX_ADDRESS = 2000;
const MAX_TITLE = 1000;
const isEntry = (e: ListedRecipe | null): e is ListedRecipe =>
  !!e &&
  [e.url, e.title, e.image].every((value) => typeof value === 'string') &&
  (e.publishedAt === null || Number.isInteger(e.publishedAt)) &&
  Array.isArray(e.reasons) &&
  e.reasons.length <= 20 &&
  e.reasons.every((r) => typeof r === 'string' && r.length <= 40);

/**
 * What staff sent, or null when it isn't a list. Pages that aren't on the cook's connected
 * blog, or have a very long address, are left out and counted. Anything a list doesn't need, such as recipe text, is dropped.
 */
export function checkedList(
  value: unknown,
  host: string
): { recipes: ListedRecipe[]; elsewhere: number } | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_LISTED * 2) return null;
  if (!value.every(isEntry)) return null;
  const recipes = value
    .filter((e) => e.url.length <= MAX_ADDRESS && isOnBlog(e.url, host))
    .map(({ url, title, image, publishedAt, reasons }) => ({
      url,
      title: title.slice(0, MAX_TITLE),
      image: image.length <= MAX_ADDRESS ? image : '',
      publishedAt,
      reasons
    }));
  return { recipes, elsewhere: value.length - recipes.length };
}
