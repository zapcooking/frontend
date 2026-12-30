/** What /kitchen/<name> answers, for every kind of name. Relays and Pantry are made up. */
import { nip19 } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATIC_NAMES, resetHandleDirectoryForTests } from '$lib/handleDirectory.server';
import { resetKitchenPagesForTests } from '$lib/kitchenPage/kitchenPage.server';
import type { KitchenPage } from '$lib/kitchenPage/kitchenPage';
import { everywhere, testCook } from '$lib/kitchenPage/testCook.testutil';
import { createRateDatabase } from '../../../test/rateDatabase';
import { FakeWebSocket, relays } from '$lib/landing/fakeRelay.testutil';

const env: Record<string, string | undefined> = {};
vi.mock('$env/dynamic/private', () => ({ env }));

const { load } = await import('./+page.server');
const { load: loadVanity } = await import('../../[handle]/[slug]/+page.server');
const { GET: whereIs } = await import('../../api/kitchen-page/[pubkey]/+server');
const { GET: recipes } = await import('../../api/kitchen-page/[pubkey]/recipes/+server');
const { GET: editor } = await import('../../api/kitchen-page/[pubkey]/editor/+server');
const { GET: choices } = await import('../../api/kitchen-page/[pubkey]/choices/+server');

const cook = testCook();
const builtIn = testCook();
const stranger = testCook();
const names: Record<string, string> = {
  testcook: cook.pubkey,
  stranger: stranger.pubkey,
  // Someone could hold the name "kitchen": /kitchen/<post> is then their post.
  kitchen: stranger.pubkey
};
/** Pantry down, or down for one name or for memberships only. */
let pantry: 'ok' | 'down' | { downFor: string } = 'ok';
/** What Pantry says about each account's membership. Not found without one. */
let members: Record<string, object> = {};
const membershipsAsked = () => asked.filter((u) => u.includes('/api/members/'));
const ACTIVE = { status: 'active', is_member: true, subscription_end: '2099-01-01T00:00:00Z' };
const ENDED = { status: 'expired', is_member: false, subscription_end: '2026-01-01T00:00:00Z' };
const CANCELLED = { ...ACTIVE, status: 'cancelled', is_member: false };
const asked: string[] = [];

type Answer = { status: number; location?: string; message?: string; data?: unknown };
const settle = (run: () => unknown): Promise<Answer> =>
  Promise.resolve()
    .then(run)
    .then(
      (data) => ({ status: 200, data }),
      (e) => {
        if (!e?.status) throw e;
        return { status: e.status, location: e.location, message: e.body?.message };
      }
    );
let headers: Record<string, string> = {};
let db: ReturnType<typeof createRateDatabase> | undefined;
const open = (name: string, search = '') =>
  settle(() =>
    load({
      params: { name },
      url: new URL(`https://zap.cooking/kitchen/${name}${search}`),
      platform: db && { env: { SCHEDULER_DB: db } },
      setHeaders: (h: object) => Object.assign(headers, h)
    } as never)
  );
const before = (name: string) =>
  settle(() => loadVanity({ params: { handle: 'kitchen', slug: name } }));
const api = async (handler: typeof whereIs, pubkey: string) => {
  const res = await handler({ params: { pubkey } } as never);
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
};

beforeEach(() => {
  db = undefined;
  env.KITCHEN_PAGES_ENABLED = 'true';
  env.KITCHEN_PAGES_ACCOUNTS = `${nip19.npubEncode(cook.pubkey)}, ${builtIn.pubkey}`;
  delete env.KITCHEN_PAGES_ALL_MEMBERS;
  env.RELAY_API_SECRET = 'test';
  members = { [cook.pubkey]: ACTIVE, [builtIn.pubkey]: ACTIVE };
  pantry = 'ok';
  asked.length = 0;
  headers = {};
  relays.clear();
  resetKitchenPagesForTests();
  resetHandleDirectoryForTests();
  STATIC_NAMES.builtin = builtIn.pubkey;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    if (pantry === 'down' || (typeof pantry === 'object' && url.endsWith(`name=${pantry.downFor}`)))
      throw new Error('down');
    const u = new URL(url);
    if (u.pathname.startsWith('/api/members/')) {
      if (typeof pantry === 'object' && pantry.downFor === 'members') throw new Error('down');
      const member = members[u.pathname.split('/').pop() ?? ''];
      return member ? Response.json(member) : new Response('', { status: 404 });
    }
    const byKey = Object.entries(names).find(([, pk]) => u.pathname.endsWith(pk));
    if (u.pathname.startsWith('/api/nip05/'))
      return byKey ? Response.json({ username: byKey[0] }) : new Response('', { status: 404 });
    const name = u.searchParams.get('name') ?? '';
    return Response.json({ names: names[name] ? { [name]: names[name] } : {} });
  });
  everywhere([
    cook.settings(),
    cook.profile(),
    cook.recipe('a'),
    builtIn.settings(),
    builtIn.recipe('b'),
    stranger.settings(),
    stranger.recipe('their-post')
  ]);
});
afterEach(() => {
  delete STATIC_NAMES.builtin;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an allowed account', () => {
  it('with a page gets the page', async () => {
    const { status, data } = await open('testcook');
    expect(status).toBe(200);
    expect(data).toMatchObject({
      kitchenPage: { name: 'testcook', displayName: 'Test Cook', recipes: [{ title: 'Recipe a' }] }
    });
    expect(headers['cache-control']).toBe('no-store');
  });

  it('with a built-in name gets it even when Pantry can’t be reached', async () => {
    pantry = 'down';
    expect((await open('builtin')).data).toMatchObject({
      kitchenPage: { name: 'builtin', recipes: [{ title: 'Recipe b' }] }
    });
    expect(asked).toEqual([]);
  });

  it('is sent from capital letters to the lowercase address', async () => {
    expect(await open('TestCook')).toMatchObject({ status: 302, location: '/kitchen/testcook' });
  });

  it('with no page, or a closed one, is sent to the profile for now', async () => {
    const profile = `/user/${nip19.npubEncode(cook.pubkey)}`;
    everywhere([cook.recipe('a')]);
    expect(await open('testcook')).toMatchObject({ status: 302, location: profile });
    resetKitchenPagesForTests();
    everywhere([cook.settings({ page: 'off' })]);
    expect(await open('testcook')).toMatchObject({ status: 302, location: profile });
  });

  it('gets a temporary error when relays can’t say whether there is a page', async () => {
    everywhere([], 'down');
    expect((await open('testcook')).status).toBe(503);
  });
});

describe('links to a cook’s blog', () => {
  const link = (url: string) => ({ title: 'Soup', image: '', url });
  const links = [
    link('https://made-up.blog/soup/'),
    link('https://www.made-up.blog/pie/'),
    link('https://other.blog/soup/'),
    link('https://sub.made-up.blog/soup/'),
    link('https://made-up.blog.evil.example/')
  ];
  const connect = (current = 1, site = 'made-up.blog') =>
    db!
      .prepare("INSERT OR REPLACE INTO kitchen_blogs VALUES (?, ?, ?, 'link', ?, 1)")
      .bind(cook.pubkey, site, `https://www.${site}/`, current)
      .run();
  const shown = async () => {
    const page = (await open('testcook')).data as { kitchenPage: KitchenPage };
    return { ...page.kitchenPage, links: page.kitchenPage.links.map((l) => l.url) };
  };

  beforeEach(() => {
    db = createRateDatabase();
    everywhere([cook.settings({ links, more: [{ title: 'News', url: 'https://news.example/' }] })]);
  });

  it('show only while that blog is connected to the cook', async () => {
    const more = [{ title: 'News', url: 'https://news.example/' }];
    expect(await shown()).toMatchObject({ blog: null, links: [], more });
    await connect();
    expect(await shown()).toMatchObject({
      blog: { host: 'www.made-up.blog', url: 'https://www.made-up.blog/' },
      links: ['https://made-up.blog/soup/', 'https://www.made-up.blog/pie/'],
      more
    });
    // The page itself is reused for a minute. This isn't.
    await connect(0);
    expect(await shown()).toMatchObject({ blog: null, links: [], more });
    await connect(1, 'other.blog');
    expect((await shown()).links).toEqual(['https://other.blog/soup/']);
  });

  it('stay when we can’t check, but nothing says the blog is connected', async () => {
    db = undefined;
    expect(await shown()).toMatchObject({ blog: null, links: links.map((l) => l.url) });
  });
});

describe('any other name', () => {
  it('answers as before, with a real 404', async () => {
    for (const name of ['stranger', 'nobody', 'Their-Post', 'not a name', '_']) {
      const now = await open(name);
      expect(now, name).toEqual(await before(name));
      expect(now.status, name).toBe(404);
    }
    const post = await open('their-post');
    expect(post).toEqual(await before('their-post'));
    expect([post.status, post.location?.slice(0, 14)]).toEqual([302, '/recipe/naddr1']);
  });

  it('is a temporary error, not a 404, when the name can’t be checked', async () => {
    pantry = 'down';
    expect((await open('testcook')).status).toBe(503);
    expect(headers['cache-control']).toBe('no-store');
    // Also when only this name's lookup fails.
    resetHandleDirectoryForTests();
    pantry = { downFor: 'testcook' };
    expect((await open('testcook')).status).toBe(503);
  });
});

describe('with the switch off', () => {
  it('everything answers as before, and no page name is looked up', async () => {
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      env.KITCHEN_PAGES_ENABLED = value;
      for (const name of ['testcook', 'builtin', 'TestCook', 'nobody', 'their-post']) {
        expect(await open(name), name).toEqual(await before(name));
      }
    }
    expect(asked.filter((u) => !u.endsWith('name=kitchen'))).toEqual([]);
    expect(headers).toEqual({});
  });

  it('the addresses the app asks give nothing away', async () => {
    env.KITCHEN_PAGES_ENABLED = 'false';
    expect((await api(whereIs, cook.pubkey)).body).toEqual({ path: null });
    expect((await api(recipes, cook.pubkey)).status).toBe(404);
  });
});

describe('links to the page', () => {
  it('go to allowed accounts with a page only', async () => {
    expect(await api(whereIs, cook.pubkey)).toMatchObject({
      body: { path: '/kitchen/testcook' },
      cache: 'public, max-age=60'
    });
    expect((await api(whereIs, builtIn.pubkey)).body).toEqual({ path: '/kitchen/builtin' });
    expect((await api(whereIs, stranger.pubkey)).body).toEqual({ path: null });
    expect((await api(whereIs, 'nonsense')).body).toEqual({ path: null });
  });

  it('aren’t remembered as missing when the name can’t be checked', async () => {
    pantry = 'down';
    expect(await api(whereIs, cook.pubkey)).toMatchObject({
      body: { path: null },
      cache: 'no-store'
    });
  });
});

describe('the full recipe list', () => {
  it('is for allowed accounts with a page, and is kept only when complete', async () => {
    expect(await api(recipes, cook.pubkey)).toMatchObject({
      status: 200,
      cache: 'public, max-age=60',
      body: { complete: true, recipes: [{ title: 'Recipe a' }] }
    });
    expect((await api(recipes, stranger.pubkey)).status).toBe(404);
    resetKitchenPagesForTests();
    everywhere([cook.recipe('a')]);
    expect((await api(recipes, cook.pubkey)).status).toBe(404);
    everywhere([], 'down');
    resetKitchenPagesForTests();
    expect(await api(recipes, cook.pubkey)).toMatchObject({
      cache: 'no-store',
      body: { complete: false, recipes: [] }
    });
  });
});

describe('choosing what the page shows', () => {
  it('is for allowed accounts only, and works before there is a page', async () => {
    everywhere([cook.recipe('a'), cook.pack('one', [cook.recipeAddress('a')])]);
    expect(await api(editor, cook.pubkey)).toEqual({
      status: 200,
      cache: 'no-store',
      body: { allowed: true, editing: 'yes', name: 'testcook', nameKnown: true }
    });
    expect((await api(choices, cook.pubkey)).body).toEqual({
      recipes: [
        {
          coordinate: cook.recipeAddress('a'),
          title: 'Recipe a',
          image: 'https://image.example/a.jpg'
        }
      ],
      packs: [{ coordinate: cook.packAddress('one'), title: 'Pack one', recipeCount: 1 }],
      complete: true
    });
    expect((await api(editor, stranger.pubkey)).body.allowed).toBe(false);
    expect((await api(choices, stranger.pubkey)).status).toBe(404);
    env.KITCHEN_PAGES_ENABLED = 'false';
    expect((await api(editor, cook.pubkey)).body.allowed).toBe(false);
    expect((await api(choices, cook.pubkey)).status).toBe(404);
  });

  it('tells a missing name from one that couldn’t be checked', async () => {
    pantry = 'down';
    expect((await api(editor, cook.pubkey)).body).toEqual({
      allowed: true,
      editing: 'unknown',
      name: null,
      nameKnown: false
    });
    expect((await api(editor, builtIn.pubkey)).body.name).toBe('builtin');
  });

  it('shows the cook their change when they view the page', async () => {
    await open('testcook');
    everywhere([cook.settings({ page: 'off' }, Math.floor(Date.now() / 1000)), cook.recipe('a')]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
    expect((await open('testcook')).status).toBe(200);
    expect((await open('testcook', '?fresh')).status).toBe(302);
  });
});

describe('memberships', () => {
  /** Everything a reader of the page asks for. */
  const seen = async () => [
    (await open('testcook')).status,
    (await api(whereIs, cook.pubkey)).body.path,
    (await api(recipes, cook.pubkey)).status
  ];
  const UP = [200, '/kitchen/testcook', 200];

  it('decide who can change a page, never who can see one', async () => {
    const cases: [string, object | undefined, typeof pantry, string, number][] = [
      ['a member', ACTIVE, 'ok', 'yes', 200],
      ['in the grace period', { ...ENDED, status: 'grace', is_member: true }, 'ok', 'yes', 200],
      ['ended', ENDED, 'ok', 'no', 403],
      ['a founder with an old end date', { ...ENDED, founder: 'current' }, 'ok', 'yes', 200],
      ['a founder with time left', { ...ACTIVE, founder: 'current' }, 'ok', 'yes', 200],
      ['a cancelled founder', { ...CANCELLED, founder: 'cancelled' }, 'ok', 'no', 403],
      ['ended, never a founder', { ...ENDED, founder: 'none' }, 'ok', 'no', 403],
      ['never a member', undefined, 'ok', 'no', 403],
      ['can’t be checked', ACTIVE, { downFor: 'members' }, 'unknown', 503]
    ];
    for (const [what, member, state, editing, status] of cases) {
      resetKitchenPagesForTests();
      members = member ? { [cook.pubkey]: member } : {};
      pantry = state;
      asked.length = 0;
      expect(await seen(), what).toEqual(UP);
      expect(membershipsAsked(), what).toEqual([]);
      expect((await api(editor, cook.pubkey)).body, what).toEqual({
        allowed: true,
        editing,
        name: 'testcook',
        nameKnown: true
      });
      expect((await api(choices, cook.pubkey)).status, what).toBe(status);
    }
  });

  it('give editing back when renewed, with nothing lost', async () => {
    members = { [cook.pubkey]: ENDED };
    expect((await api(editor, cook.pubkey)).body.editing).toBe('no');
    members = { [cook.pubkey]: ACTIVE };
    expect((await api(editor, cook.pubkey)).body.editing).toBe('yes');
    expect(await seen()).toEqual(UP);
  });

  it('are unknown, not missing, when the server has no key to ask with', async () => {
    delete env.RELAY_API_SECRET;
    expect((await api(editor, cook.pubkey)).body.editing).toBe('unknown');
  });

  it('aren’t enough while pages are only for the accounts on the list', async () => {
    members[stranger.pubkey] = ACTIVE;
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      env.KITCHEN_PAGES_ALL_MEMBERS = value;
      expect((await api(editor, stranger.pubkey)).body).toMatchObject({
        allowed: false,
        editing: 'no'
      });
      expect((await open('stranger')).status).toBe(404);
    }
    // An empty list is nobody, not everybody.
    env.KITCHEN_PAGES_ACCOUNTS = '';
    expect((await api(editor, cook.pubkey)).body.allowed).toBe(false);
    expect(membershipsAsked()).toEqual([]);
  });
});

describe('open to every member', () => {
  beforeEach(() => {
    env.KITCHEN_PAGES_ALL_MEMBERS = 'true';
    delete env.KITCHEN_PAGES_ACCOUNTS;
  });

  it('a member who was never on the list can have a page', async () => {
    members = { [stranger.pubkey]: ACTIVE };
    expect((await api(editor, stranger.pubkey)).body).toMatchObject({
      allowed: true,
      editing: 'yes'
    });
    expect((await open('stranger')).status).toBe(200);
    members = {};
    expect((await open('stranger')).status).toBe(200);
  });

  it('someone who isn’t a member is told so, and nothing is read for them', async () => {
    members = {};
    relays.clear();
    expect((await api(editor, stranger.pubkey)).body).toMatchObject({
      allowed: true,
      editing: 'no'
    });
    expect((await api(choices, stranger.pubkey)).status).toBe(403);
    expect([...relays.values()].flatMap((r) => r.reqs)).toEqual([]);
  });

  it('says when a member has no name yet', async () => {
    const nameless = testCook();
    members = { [nameless.pubkey]: ACTIVE };
    expect((await api(editor, nameless.pubkey)).body).toEqual({
      allowed: true,
      editing: 'yes',
      name: null,
      nameKnown: true
    });
  });

  it('something that isn’t an account asks nobody anything', async () => {
    for (const bad of ['nonsense', '../stats', 'a'.repeat(63), '']) {
      expect((await api(editor, bad)).body.allowed, bad).toBe(false);
      expect((await api(whereIs, bad)).body, bad).toEqual({ path: null });
      expect((await api(recipes, bad)).status, bad).toBe(404);
      expect((await api(choices, bad)).status, bad).toBe(404);
    }
    expect(asked).toEqual([]);
  });

  it('is still off with the main switch off', async () => {
    env.KITCHEN_PAGES_ENABLED = 'false';
    expect(await open('testcook')).toEqual(await before('testcook'));
    expect((await api(editor, cook.pubkey)).body.allowed).toBe(false);
    expect((await api(whereIs, cook.pubkey)).body).toEqual({ path: null });
    expect((await api(recipes, cook.pubkey)).status).toBe(404);
    expect((await api(choices, cook.pubkey)).status).toBe(404);
    expect(membershipsAsked()).toEqual([]);
  });
});
