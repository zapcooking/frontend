/**
 * Which blogs cooks have shown are theirs (D1, migration 0016). One blog belongs to one
 * account. It stays with that account after its proof is gone, so whoever comes next is
 * looked at by a person.
 *
 * Before each batch of imports, call `checkBlog` again with the saved address: only `proven`
 * may go on. `missing` has already stopped the blog from counting as proven. After `blocked`,
 * `failed` or `name-unknown` we don't know, so the import waits and nothing changes. A blocked
 * blog needs a person's check again, which moves `checkedAt`.
 */
import { lookupName } from '$lib/handleDirectory.server';
import { blogCode, blogLink, siteOf, type BlogAddress } from './blogAddress';
import { findProof, looksLikeChallenge, readHomepage } from './blogPage.server';

export type BlogDb = Pick<NonNullable<NonNullable<App.Platform['env']>['SCHEDULER_DB']>, 'prepare'>;
type Proof = 'link' | 'code';

export interface Blog {
  url: string;
  host: string;
  proof: Proof;
  /** Unix seconds. */
  checkedAt: number;
}

export type BlogCheck =
  | { state: 'proven' | 'missing' | 'blocked' | 'taken' | 'failed' | 'name-unknown'; host: string }
  | { state: 'moved'; host: string; to: string };

const seconds = () => Math.floor(Date.now() / 1000);
const hostOf = (url: string) => new URL(url).hostname;

/** The blog this account has a current proof for. */
export async function provenBlog(db: BlogDb, pubkey: string): Promise<Blog | null> {
  const row = await db
    .prepare('SELECT url, proof, checked_at FROM kitchen_blogs WHERE pubkey = ? AND current = 1')
    .bind(pubkey)
    .first<{ url: string; proof: Proof; checked_at: number }>();
  return (
    row && {
      url: row.url,
      host: hostOf(row.url),
      proof: row.proof,
      checkedAt: row.checked_at
    }
  );
}

/** False when the blog belongs to another account. One write decides, so two can't both win. */
async function claim(db: BlogDb, pubkey: string, url: string, proof: Proof): Promise<boolean> {
  const site = siteOf(hostOf(url));
  const { meta } = await db
    .prepare(
      `INSERT INTO kitchen_blogs (pubkey, site, url, proof, current, checked_at)
       SELECT ?, ?, ?, ?, 1, ?
       WHERE NOT EXISTS (SELECT 1 FROM kitchen_blogs WHERE site = ? AND pubkey <> ?)
       ON CONFLICT (pubkey) DO UPDATE SET site = excluded.site, url = excluded.url,
         proof = excluded.proof, current = 1, checked_at = excluded.checked_at`
    )
    .bind(pubkey, site, url, proof, seconds(), site, pubkey)
    .run();
  return meta.changes > 0;
}

const proofGone = (db: BlogDb, pubkey: string, site: string) =>
  db
    .prepare('UPDATE kitchen_blogs SET current = 0 WHERE pubkey = ? AND site = ?')
    .bind(pubkey, site)
    .run();

const askForReview = (db: BlogDb, pubkey: string, url: string, reason: 'blocked' | 'taken') =>
  db
    .prepare(
      `INSERT INTO kitchen_blog_reviews (pubkey, site, url, reason, asked_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (pubkey, site) WHERE closed_at IS NULL
       DO UPDATE SET url = excluded.url, reason = excluded.reason`
    )
    .bind(pubkey, siteOf(hostOf(url)), url, reason, seconds())
    .run();

/** Opens the blog's homepage, looks for this account's link or code, and saves the answer. */
export async function checkBlog({
  db,
  pubkey,
  blog,
  apiSecret
}: {
  db: BlogDb;
  pubkey: string;
  blog: Extract<BlogAddress, { ok: true }>;
  apiSecret: string | undefined;
}): Promise<BlogCheck> {
  const { host, site } = blog;
  const [page, name, code] = await Promise.all([
    readHomepage(blog.url),
    lookupName(pubkey, apiSecret),
    blogCode(pubkey, site)
  ]);
  if (page.state === 'moved') return { state: 'moved', host, to: page.to };
  if (page.state === 'failed') return { state: 'failed', host };

  let proof: Proof | null = null;
  if (page.state === 'page') {
    try {
      proof = findProof(page.html, {
        link: name.ok && name.value ? blogLink(name.value) : null,
        code
      });
    } catch (error) {
      console.warn('[kitchen blog] Could not read a page:', (error as Error)?.message);
      return { state: 'failed', host };
    }
  }
  if (page.state === 'blocked' || (!proof && looksLikeChallenge(page.html))) {
    await askForReview(db, pubkey, blog.url, 'blocked');
    return { state: 'blocked', host };
  }
  if (!proof) {
    // The link may well be there: without the name, we can't tell.
    if (!name.ok) return { state: 'name-unknown', host };
    await proofGone(db, pubkey, site);
    return { state: 'missing', host };
  }
  if (!(await claim(db, pubkey, page.url, proof))) {
    await askForReview(db, pubkey, page.url, 'taken');
    return { state: 'taken', host: hostOf(page.url) };
  }
  await db
    .prepare(
      `UPDATE kitchen_blog_reviews SET closed_at = ?
       WHERE pubkey = ? AND site = ? AND closed_at IS NULL`
    )
    .bind(seconds(), pubkey, site)
    .run();
  return { state: 'proven', host: hostOf(page.url) };
}

// ── For staff ────────────────────────────────────────────────────

export interface BlogReview {
  id: number;
  pubkey: string;
  url: string;
  reason: 'blocked' | 'taken';
  asked_at: number;
  /** The other account that has this blog, if there is one. */
  holder: string | null;
}

export const openReviews = async (db: BlogDb): Promise<BlogReview[]> =>
  (
    await db
      .prepare(
        `SELECT r.id, r.pubkey, r.url, r.reason, r.asked_at, b.pubkey AS holder
         FROM kitchen_blog_reviews r
         LEFT JOIN kitchen_blogs b ON b.site = r.site AND b.pubkey <> r.pubkey
         WHERE r.closed_at IS NULL ORDER BY r.asked_at, r.id LIMIT ?`
      )
      .bind(200)
      .all<BlogReview>()
  ).results;

/**
 * What a person saw on the homepage. `taken` means another account has the blog, so it isn't
 * given to this one unless the person was told that and chose `move`.
 */
export async function closeReview(
  db: BlogDb,
  id: number,
  by: string,
  { saw, note, move }: { saw: Proof | 'nothing'; note: string; move: boolean }
): Promise<'closed' | 'taken' | 'not-found'> {
  const review = await db
    .prepare(
      'SELECT pubkey, site, url FROM kitchen_blog_reviews WHERE id = ? AND closed_at IS NULL'
    )
    .bind(id)
    .first<{ pubkey: string; site: string; url: string }>();
  if (!review) return 'not-found';
  const { pubkey, site, url } = review;

  if (saw === 'nothing') await proofGone(db, pubkey, site);
  else {
    if (move)
      await db
        .prepare('DELETE FROM kitchen_blogs WHERE site = ? AND pubkey <> ?')
        .bind(site, pubkey)
        .run();
    if (!(await claim(db, pubkey, url, saw))) {
      await askForReview(db, pubkey, url, 'taken');
      return 'taken';
    }
  }
  await db
    .prepare(
      `UPDATE kitchen_blog_reviews SET closed_at = ?, closed_by = ?, saw = ?, note = ?
       WHERE id = ? AND closed_at IS NULL`
    )
    .bind(seconds(), by, saw, note || null, id)
    .run();
  return 'closed';
}

/** For account deletion. */
export async function deleteBlog(db: BlogDb, pubkey: string): Promise<void> {
  await db.prepare('DELETE FROM kitchen_blogs WHERE pubkey = ?').bind(pubkey).run();
  await db.prepare('DELETE FROM kitchen_blog_reviews WHERE pubkey = ?').bind(pubkey).run();
}
