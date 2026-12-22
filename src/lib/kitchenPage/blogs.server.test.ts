/**
 * Checking that a blog belongs to a cook, through the real endpoints: signed requests, real
 * SQLite with the real migration, and made-up blogs, cooks and Pantry.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHandleDirectoryForTests } from '$lib/handleDirectory.server';
import { sha256Hex } from '$lib/nip98';
import { createRateDatabase } from '../../test/rateDatabase';
import { blogCode, codeHtml, linkHtml } from './blogAddress';

const env: Record<string, string | undefined> = {};
vi.mock('$env/dynamic/private', () => ({ env }));
const staff = vi.hoisted(() => ({ sk: new Uint8Array(32).fill(7), pubkeys: [] as string[] }));
vi.mock('$lib/adminAuth', () => ({ ADMIN_PUBKEYS: staff.pubkeys }));
staff.pubkeys.push(getPublicKey(staff.sk));

const { GET, POST } = await import('../../routes/api/kitchen-page/[pubkey]/blog/+server');
const admin = await import('../../routes/api/admin/kitchen-blogs/+server');
const { deleteBlog } = await import('./blogs.server');

const person = (name: string) => {
  const sk = generateSecretKey();
  return { sk, name, pubkey: getPublicKey(sk) };
};
const cook = person('testcook');
const other = person('othercook');
const nameless = person('');
const stranger = person('stranger');
const people = [cook, other, nameless, stranger];

type Db = ReturnType<typeof createRateDatabase>;
let db: Db;
let blogs: Record<string, () => Response | Promise<Response>>;
let pantry: 'ok' | 'down';
let opened: string[];
let membership: 'active' | 'ended' | 'down';

const page =
  (body: string, head = '') =>
  () =>
    new Response(`<html><head>${head}</head><body>${body}</body></html>`, {
      headers: { 'Content-Type': 'text/html' }
    });
const blocks = () => new Response('', { status: 403 });

beforeEach(() => {
  resetHandleDirectoryForTests();
  db = createRateDatabase();
  blogs = {};
  pantry = 'ok';
  opened = [];
  membership = 'active';
  env.KITCHEN_PAGES_ENABLED = 'true';
  env.KITCHEN_PAGES_ACCOUNTS = [cook, other, nameless].map((p) => p.pubkey).join();
  env.RELAY_API_SECRET = 'made-up';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    if (url.hostname === 'pantry.zap.cooking') {
      if (url.pathname.startsWith('/api/members/'))
        return membership === 'down'
          ? new Response('', { status: 500 })
          : Response.json({ status: membership, is_member: membership === 'active' });
      if (pantry === 'down') return new Response('', { status: 500 });
      const username = people.find((p) => url.pathname.endsWith(p.pubkey))?.name;
      return username ? Response.json({ username }) : new Response('', { status: 404 });
    }
    opened.push(input);
    if (!blogs[input]) throw new TypeError('no such host');
    return blogs[input]();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function signed(url: string, method: string, sk: Uint8Array, body?: string) {
  const tags = [
    ['u', url],
    ['method', method]
  ];
  if (body !== undefined) tags.push(['payload', await sha256Hex(new TextEncoder().encode(body))]);
  const event = finalizeEvent(
    { kind: 27235, tags, content: '', created_at: Math.floor(Date.now() / 1000) },
    sk
  );
  return new Request(url, {
    method,
    body,
    headers: { Authorization: `Nostr ${btoa(JSON.stringify(event))}` }
  });
}
const platform = () => ({ env: { SCHEDULER_DB: db } });
const read = async (res: Response) => ({ status: res.status, ...(await res.json()) });

const check = async (who: typeof cook, blog = 'made-up.blog', signer = who) => {
  const url = `https://zap.cooking/api/kitchen-page/${who.pubkey}/blog`;
  const request = await signed(url, 'POST', signer.sk, JSON.stringify({ blog }));
  return read(
    await POST({ params: { pubkey: who.pubkey }, request, platform: platform() } as never)
  );
};
const shown = async (who: typeof cook) =>
  read(await GET({ params: { pubkey: who.pubkey }, platform: platform() } as never));

const ADMIN = 'https://zap.cooking/api/admin/kitchen-blogs';
const queue = async (sk = staff.sk) =>
  read(await admin.GET({ request: await signed(ADMIN, 'GET', sk), platform: platform() } as never));
const decide = async (body: object, sk = staff.sk) =>
  read(
    await admin.POST({
      request: await signed(ADMIN, 'POST', sk, JSON.stringify(body)),
      platform: platform()
    } as never)
  );

const HOME = 'https://made-up.blog/';

describe('who can check a blog', () => {
  beforeEach(() => (blogs[HOME] = page(linkHtml('testcook'))));

  it('nobody, while pages are off', async () => {
    env.KITCHEN_PAGES_ENABLED = 'false';
    expect((await check(cook)).status).toBe(404);
    expect((await shown(cook)).status).toBe(404);
    expect(opened).toEqual([]);
  });
  it('only an allowed account, signed in as itself', async () => {
    expect((await check(stranger)).status).toBe(404);
    expect((await check(cook, 'made-up.blog', other)).status).toBe(401);
    const unsigned = new Request(HOME, { method: 'POST', body: '{}' });
    const res = await POST({
      params: { pubkey: cook.pubkey },
      request: unsigned,
      platform: platform()
    } as never);
    expect(res.status).toBe(401);
    expect(opened).toEqual([]);
    expect((await check(cook)).state).toBe('proven');
  });
  it('only a member, but a connected blog stays when the membership ends', async () => {
    expect((await check(cook)).state).toBe('proven');
    opened = [];
    membership = 'ended';
    expect(await check(cook)).toEqual({ status: 403, state: 'member' });
    membership = 'down';
    expect(await check(cook)).toEqual({ status: 503, state: 'unavailable' });
    expect(opened).toEqual([]);
    expect(await shown(cook)).toEqual({ status: 200, host: 'made-up.blog' });
  });
  it('ten times an hour for each account', async () => {
    const states = await Promise.all(Array.from({ length: 12 }, () => check(cook)));
    expect(states.filter((s) => s.state === 'proven')).toHaveLength(10);
    expect(states.filter((s) => s.status === 429 && s.state === 'limit')).toHaveLength(2);
    expect(opened).toHaveLength(10);
    expect((await check(other)).state).toBe('missing');
  });
  it('not without the database', async () => {
    db = undefined as never;
    vi.stubEnv('DEV', false);
    expect(await check(cook)).toMatchObject({ status: 503, state: 'unavailable' });
    expect(await shown(cook)).toMatchObject({ status: 503 });
    expect(opened).toEqual([]);
    vi.unstubAllEnvs();
  });
  it('with an address that can be checked', async () => {
    expect(await check(cook, 'http://127.0.0.1/')).toMatchObject({ status: 400, state: 'invalid' });
    expect(await check(cook, 'site.com/@me')).toMatchObject({ status: 400, state: 'path' });
    expect(opened).toEqual([]);
    expect(db.rows('rate_counts')).toEqual([]);
  });
});

describe('what a check finds', () => {
  it('the link', async () => {
    blogs[HOME] = page(linkHtml('testcook'));
    expect(await check(cook)).toEqual({ status: 200, state: 'proven', host: 'made-up.blog' });
    expect(await shown(cook)).toEqual({ status: 200, host: 'made-up.blog' });
    expect(opened).toEqual([HOME]);
  });
  it('the code, even for an account with no name', async () => {
    blogs[HOME] = page('', codeHtml(await blogCode(nameless.pubkey, 'made-up.blog')));
    expect((await check(nameless)).state).toBe('proven');
    expect(db.rows('kitchen_blogs')).toMatchObject([{ proof: 'code' }]);
  });
  it('the hostname the blog ends up at', async () => {
    blogs[HOME] = () =>
      new Response('', { status: 301, headers: { Location: 'https://www.made-up.blog/' } });
    blogs['https://www.made-up.blog/'] = page(linkHtml('testcook'));
    expect(await check(cook)).toMatchObject({ state: 'proven', host: 'www.made-up.blog' });
    expect(db.rows('kitchen_blogs')).toMatchObject([
      { site: 'made-up.blog', url: 'https://www.made-up.blog/' }
    ]);
  });
  it('nothing: someone else’s link or code doesn’t count', async () => {
    blogs[HOME] = page(
      linkHtml('othercook') + linkHtml('testcook2'),
      codeHtml(await blogCode(other.pubkey, 'made-up.blog')) +
        codeHtml(await blogCode(cook.pubkey, 'another.blog'))
    );
    expect(await check(cook)).toEqual({ status: 200, state: 'missing', host: 'made-up.blog' });
    expect((await shown(cook)).host).toBeNull();
  });
  it('a different answer for each thing that can go wrong', async () => {
    expect((await check(cook, 'nowhere.blog')).state).toBe('failed');
    blogs[HOME] = blocks;
    expect((await check(cook)).state).toBe('blocked');
    blogs['https://moved.blog/'] = () =>
      new Response('', { status: 302, headers: { Location: 'https://made-up.blog/' } });
    expect(await check(cook, 'moved.blog')).toMatchObject({ state: 'moved', to: HOME });
    blogs['https://robot.blog/'] = page('<script>window._cf_chl_opt={}</script>');
    expect((await check(cook, 'robot.blog')).state).toBe('blocked');
    blogs['https://deep.blog/'] = page('<div>'.repeat(5000));
    expect((await check(cook, 'deep.blog')).state).toBe('failed');
  });
  it('that the name is unknown, when Pantry is down and there’s no code', async () => {
    pantry = 'down';
    blogs[HOME] = page(linkHtml('testcook'));
    expect((await check(cook)).state).toBe('name-unknown');
    blogs[HOME] = page('', codeHtml(await blogCode(cook.pubkey, 'made-up.blog')));
    expect((await check(cook)).state).toBe('proven');
  });
});

describe('checking again', () => {
  beforeEach(async () => {
    blogs[HOME] = page(linkHtml('testcook'));
    await check(cook);
  });
  it('stops counting once the proof is gone, and starts again when it’s back', async () => {
    blogs[HOME] = page('');
    expect((await check(cook)).state).toBe('missing');
    expect((await shown(cook)).host).toBeNull();
    blogs[HOME] = page(linkHtml('testcook'));
    await check(cook);
    expect((await shown(cook)).host).toBe('made-up.blog');
  });
  it('keeps the proof when we can’t tell', async () => {
    const before = db.rows('kitchen_blogs');
    delete blogs[HOME];
    expect((await check(cook)).state).toBe('failed');
    blogs[HOME] = blocks;
    expect((await check(cook)).state).toBe('blocked');
    resetHandleDirectoryForTests();
    pantry = 'down';
    blogs[HOME] = page('');
    expect((await check(cook)).state).toBe('name-unknown');
    expect(db.rows('kitchen_blogs')).toEqual(before);
    expect((await shown(cook)).host).toBe('made-up.blog');
  });
  it('keeps the proof when a different blog has none', async () => {
    blogs['https://second.blog/'] = page('');
    expect((await check(cook, 'second.blog')).state).toBe('missing');
    expect((await shown(cook)).host).toBe('made-up.blog');
  });
  it('moves to a different blog, which frees the first one', async () => {
    blogs['https://second.blog/'] = page(linkHtml('testcook'));
    await check(cook, 'second.blog');
    expect((await shown(cook)).host).toBe('second.blog');
    blogs[HOME] = page(linkHtml('othercook'));
    expect((await check(other)).state).toBe('proven');
  });
});

describe('one blog, one account', () => {
  const both = page(linkHtml('testcook') + linkHtml('othercook'));

  it('stops the second one, with www or without, and even after the proof is gone', async () => {
    blogs[HOME] = both;
    blogs['https://www.made-up.blog/'] = both;
    await check(cook);
    expect(await check(other)).toMatchObject({ state: 'taken' });
    expect((await check(other, 'www.made-up.blog')).state).toBe('taken');
    blogs[HOME] = page(linkHtml('othercook'));
    await check(cook);
    expect((await check(other)).state).toBe('taken');
    expect((await shown(other)).host).toBeNull();
    expect(db.rows('kitchen_blog_reviews')).toMatchObject([
      { pubkey: other.pubkey, reason: 'taken', closed_at: null }
    ]);
  });
  it('lets only one through when both check at once', async () => {
    blogs[HOME] = both;
    const states = (await Promise.all([check(cook), check(other)])).map((s) => s.state);
    expect(states.sort()).toEqual(['proven', 'taken']);
    expect(db.rows('kitchen_blogs')).toHaveLength(1);
  });
});

describe('a person’s check', () => {
  it('is only for staff', async () => {
    expect((await queue(cook.sk)).status).toBe(403);
    expect((await decide({ id: 1, saw: 'link' }, cook.sk)).status).toBe(403);
  });
  it('shows what to look for, and records who looked, when, and what they saw', async () => {
    blogs[HOME] = blocks;
    await check(cook);
    await check(cook);
    const { reviews } = await queue();
    const recently = (at: unknown) => Math.abs(Number(at) - Date.now() / 1000) < 60;
    expect(recently(reviews[0].asked_at)).toBe(true);
    expect(reviews).toEqual([
      {
        id: 1,
        pubkey: cook.pubkey,
        url: HOME,
        reason: 'blocked',
        asked_at: reviews[0].asked_at,
        holder: null,
        link: 'https://zap.cooking/kitchen/testcook',
        code: await blogCode(cook.pubkey, 'made-up.blog')
      }
    ]);
    expect(await decide({ id: 1, saw: 'link', note: ' In the footer. ' })).toMatchObject({
      ok: true
    });
    expect((await shown(cook)).host).toBe('made-up.blog');
    expect(db.rows('kitchen_blog_reviews')).toMatchObject([
      {
        closed_by: staff.pubkeys[0],
        saw: 'link',
        note: 'In the footer.'
      }
    ]);
    expect(recently(db.rows('kitchen_blog_reviews')[0].closed_at)).toBe(true);
    expect((await queue()).reviews).toEqual([]);
    expect((await decide({ id: 1, saw: 'nothing' })).status).toBe(404);
    // The next batch needs another one. The first stays on record.
    await check(cook);
    const [next, ...more] = (await queue()).reviews;
    expect(more).toEqual([]);
    expect(next.id).not.toBe(1);
    // Having it already isn't the same as another account having it.
    expect(next.holder).toBeNull();
    expect(await decide({ id: next.id, saw: 'nothing' })).toMatchObject({ ok: true });
    expect((await shown(cook)).host).toBeNull();
    expect(db.rows('kitchen_blog_reviews')).toHaveLength(2);
  });
  it('isn’t needed once a later check passes', async () => {
    blogs[HOME] = blocks;
    await check(cook);
    blogs[HOME] = page(linkHtml('testcook'));
    await check(cook);
    expect((await queue()).reviews).toEqual([]);
  });
  it('never takes a blog from another account by accident', async () => {
    blogs[HOME] = blocks;
    await check(other);
    blogs[HOME] = page(linkHtml('testcook'));
    await check(cook);
    expect(await decide({ id: 1, saw: 'link' })).toMatchObject({ status: 409, error: 'taken' });
    expect((await shown(cook)).host).toBe('made-up.blog');
    expect((await queue()).reviews).toMatchObject([
      { id: 1, reason: 'taken', holder: cook.pubkey }
    ]);
    expect(await decide({ id: 1, saw: 'link', move: true })).toMatchObject({ ok: true });
    expect((await shown(cook)).host).toBeNull();
    expect((await shown(other)).host).toBe('made-up.blog');
  });
  it('refuses anything it doesn’t understand', async () => {
    for (const body of [
      {},
      { id: '1', saw: 'link' },
      { id: 1, saw: 'yes' },
      { id: 1, saw: 'link', note: 'a'.repeat(501) }
    ])
      expect((await decide(body)).status).toBe(400);
  });
});

it('forgets everything about a deleted account, and only that one', async () => {
  blogs[HOME] = page(linkHtml('testcook'));
  blogs['https://second.blog/'] = page(linkHtml('othercook'));
  await check(cook);
  await check(other, 'second.blog');
  await check(other);
  blogs['https://third.blog/'] = blocks;
  await check(cook, 'third.blog');
  await deleteBlog(db, cook.pubkey);
  expect(db.rows('kitchen_blogs')).toMatchObject([{ pubkey: other.pubkey }]);
  expect(db.rows('kitchen_blog_reviews').every((r) => r.pubkey === other.pubkey)).toBe(true);
});
