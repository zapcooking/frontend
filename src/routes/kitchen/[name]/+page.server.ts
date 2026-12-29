/**
 * A cook's public page: zap.cooking/kitchen/<name>.
 *
 * Only allowed accounts have one (access.server.ts), and it stays up when a membership ends. With the switch off, or for any other
 * name, this answers as it did before this route existed: as /<handle>/<slug>, where the
 * handle is "kitchen".
 */
import { error, redirect } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { lookupPubkey } from '$lib/handleDirectory.server';
import { kitchenPagesOn, mayShowKitchenPage } from '$lib/kitchenPage/access.server';
import { provenBlog } from '$lib/kitchenPage/blogs.server';
import type { KitchenPage } from '$lib/kitchenPage/kitchenPage';
import { loadKitchenPage, profilePath } from '$lib/kitchenPage/kitchenPage.server';
import { isOnBlog } from '$lib/kitchenPage/links';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';
import { openVanityLink } from '$lib/vanityLink.server';
import type { PageServerLoad } from './$types';

const TRY_AGAIN = 'This page can’t be opened right now. Try again in a minute.';

/** The blog that's connected to this cook now. Undefined when we couldn't check. */
async function connectedBlog(
  platform: App.Platform | undefined,
  pubkey: string
): Promise<KitchenPage['blog'] | undefined> {
  try {
    const db = platform?.env?.SCHEDULER_DB;
    if (!db) throw new Error('no database');
    const blog = await provenBlog(db, pubkey);
    return blog && { host: blog.host, url: blog.url };
  } catch (error) {
    console.error('[kitchen page] Could not look up the blog:', error);
    return undefined;
  }
}

export const load: PageServerLoad = async ({ params, platform, setHeaders, url }) => {
  const asBefore = async (): Promise<never> =>
    openVanityLink({ params: { handle: 'kitchen', slug: params.name }, platform });
  if (!kitchenPagesOn(env)) return asBefore();

  const name = params.name.toLowerCase();
  const owner = await lookupPubkey(name);
  if (owner.ok && (!owner.value || !mayShowKitchenPage(env, owner.value))) return asBefore();

  // From here the answer can change at any moment: names, page settings, the switch.
  setHeaders({ 'cache-control': 'no-store' });
  if (!owner.ok) throw error(503, TRY_AGAIN);
  const pubkey = owner.value as string;
  const moderation = await loadReadsModerationLists(platform?.env?.GATED_CONTENT ?? null);
  // "View your page" in My Kitchen asks for this, so a cook sees what they just saved.
  const fresh = url.searchParams.has('fresh');
  const [loaded, blog] = await Promise.all([
    loadKitchenPage({ pubkey, moderation }, { fresh }),
    connectedBlog(platform, pubkey)
  ]);
  if (loaded.state === 'unknown') throw error(503, TRY_AGAIN);
  if (loaded.state === 'none') throw redirect(302, profilePath(pubkey));
  if (params.name !== name) throw redirect(302, `/kitchen/${name}`);

  // Anyone can sign a link to anywhere, so only the cook's own blog counts. When we couldn't
  // check, the links stay: a cook's page shouldn't empty because our database is down.
  const links =
    blog === undefined
      ? loaded.page.links
      : loaded.page.links.filter((l) => isOnBlog(l.url, blog?.host));
  const kitchenPage: KitchenPage = { name, ...loaded.page, blog: blog ?? null, links };
  return { kitchenPage };
};
