/** What /kitchen/<name> answers, for every kind of name. Relays and Pantry are made up. */
import { nip19 } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATIC_NAMES, resetHandleDirectoryForTests } from '$lib/handleDirectory.server';
import { resetKitchenPagesForTests } from '$lib/kitchenPage/kitchenPage.server';
import { everywhere, testCook } from '$lib/kitchenPage/testCook.testutil';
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
/** Pantry down, or down for one name only. */
let pantry: 'ok' | 'down' | { downFor: string } = 'ok';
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
const open = (name: string, search = '') =>
  settle(() =>
    load({
      params: { name },
      url: new URL(`https://zap.cooking/kitchen/${name}${search}`),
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
  env.KITCHEN_PAGES_ENABLED = 'true';
  env.KITCHEN_PAGES_ACCOUNTS = `${nip19.npubEncode(cook.pubkey)}, ${builtIn.pubkey}`;
  env.RELAY_API_SECRET = 'test';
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
      body: { allowed: true, name: 'testcook', nameKnown: true }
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
