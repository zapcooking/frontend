/** The preview card of a friend's link: whose name it shows, and when it shows none. */
import { beforeEach, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

const h = vi.hoisted(() => ({
  profile: null as object | null,
  asked: [] as string[],
  found: { ok: true, value: null } as { ok: boolean; value?: string | null }
}));
vi.mock('./recipePackOg.server', () => ({
  raceRelays: async (filter: { authors: string[] }) => {
    h.asked.push(filter.authors[0]);
    return h.profile && { content: JSON.stringify(h.profile) };
  }
}));
vi.mock('./handleDirectory.server', () => ({ lookupPubkey: async () => h.found }));

import { FALLBACK_FRIEND_OG, buildOgTagBlock, matchFriendOgRoute, resolveFriendOgMeta } from './recipeOgHtml.server';

const PK = 'ab'.repeat(32);
const NPUB = nip19.npubEncode(PK);
beforeEach(() => {
  h.profile = { name: 'dan', display_name: 'Daniel' };
  h.asked = [];
  h.found = { ok: true, value: PK };
});

it('matches only links that name someone', () => {
  expect(matchFriendOgRoute('/with/daniel')).toEqual({ slug: 'daniel' });
  expect(matchFriendOgRoute('/with/daniel/')).toEqual({ slug: 'daniel' });
  for (const path of ['/with', '/with/', '/with/a/b', '/within/daniel']) expect(matchFriendOgRoute(path)).toBeNull();
});

it("shows the name in the sender's profile, for a name and for an npub", async () => {
  for (const slug of ['daniel', NPUB]) {
    expect((await resolveFriendOgMeta(slug)).ogTitle).toBe('Daniel invited you to Zap Cooking');
  }
  expect(h.asked).toEqual([PK, PK]);
  h.profile = { name: 'dan', display_name: ' ' };
  expect((await resolveFriendOgMeta('daniel')).ogTitle).toBe('dan invited you to Zap Cooking');
});

it('names nobody, and is not kept, when the name is unknown, the lookup is down or there is no profile', async () => {
  h.found = { ok: true, value: null };
  expect(await resolveFriendOgMeta('seth-the-chef')).toBe(FALLBACK_FRIEND_OG);
  h.found = { ok: false };
  expect(await resolveFriendOgMeta('daniel')).toBe(FALLBACK_FRIEND_OG);
  expect(h.asked).toEqual([]);
  for (const profile of [null, {}, { name: 7 }]) {
    h.profile = profile;
    expect(await resolveFriendOgMeta(NPUB)).toBe(FALLBACK_FRIEND_OG);
  }
  for (const slug of ['%', '%3Cb%3E', 'npub1cut']) expect(await resolveFriendOgMeta(slug)).toBe(FALLBACK_FRIEND_OG);
  expect(JSON.stringify(FALLBACK_FRIEND_OG)).not.toMatch(/seth|daniel/i);
});

it('keeps a name from writing its own tags, and cuts a very long one', async () => {
  h.profile = { name: '"><script>x</script>' };
  const block = await buildOgTagBlock(await resolveFriendOgMeta(NPUB), `https://zap.cooking/with/${NPUB}`);
  expect(block).not.toContain('<script>');
  expect(block).toContain('&quot;&gt;&lt;script&gt;');
  expect(block).toContain('og:image:height" content="630"');
  h.profile = { name: 'x'.repeat(500) };
  expect((await resolveFriendOgMeta(NPUB)).ogTitle.length).toBeLessThan(100);
});
