/**
 * The private list of a blog's recipes, through the real endpoints: signed requests, real
 * SQLite with the real migration, and made-up blogs, cooks and recipes.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '$lib/nip98';
import { createRateDatabase } from '../../test/rateDatabase';
import { importPage, readPage } from './blogRecipe';
import { linkable, listedRecipes, type ListedRecipe } from './list';

const env: Record<string, string | undefined> = {};
vi.mock('$env/dynamic/private', () => ({ env }));
const staff = vi.hoisted(() => ({ sk: new Uint8Array(32).fill(7), pubkeys: [] as string[] }));
vi.mock('$lib/adminAuth', () => ({ ADMIN_PUBKEYS: staff.pubkeys }));
staff.pubkeys.push(getPublicKey(staff.sk));

const { GET, DELETE } = await import('../../routes/api/kitchen-page/[pubkey]/blog-list/+server');
const { POST } = await import('../../routes/api/admin/blog-lists/+server');
const { openList, saveList } = await import('./list.server');

const person = () => {
  const sk = generateSecretKey();
  return { sk, pubkey: getPublicKey(sk) };
};
const cook = person();
const other = person();
const stranger = person();

let db: ReturnType<typeof createRateDatabase>;
const platform = () => ({ env: { SCHEDULER_DB: db } });

const connect = (who: typeof cook, site: string, current = 1) =>
  db
    .prepare(
      `INSERT OR REPLACE INTO kitchen_blogs (pubkey, site, url, proof, current, checked_at)
       VALUES (?, ?, ?, 'link', ?, 1)`
    )
    .bind(who.pubkey, site, `https://www.${site}/`, current)
    .run();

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
const read = async (res: Response) => ({
  status: res.status,
  cache: res.headers.get('cache-control'),
  ...(await res.json())
});

async function ask(handler: typeof GET, whose: typeof cook, signer = whose) {
  const method = handler === GET ? 'GET' : 'DELETE';
  const url = `https://zap.cooking/api/kitchen-page/${whose.pubkey}/blog-list`;
  const request = await signed(url, method, signer.sk);
  return read(
    await handler({ params: { pubkey: whose.pubkey }, request, platform: platform() } as never)
  );
}
async function load(body: unknown, sk = staff.sk) {
  const url = 'https://zap.cooking/api/admin/blog-lists';
  const request = await signed(url, 'POST', sk, JSON.stringify(body));
  return read(await POST({ request, platform: platform() } as never));
}

const entry = (n: number, more: Partial<ListedRecipe> = {}): ListedRecipe => ({
  url: `https://made-up.blog/recipe-${n}/`,
  title: `Recipe ${n}`,
  image: `https://made-up.blog/${n}.jpg`,
  publishedAt: 1_700_000_000 - n,
  reasons: [],
  ...more
});

beforeEach(async () => {
  db = createRateDatabase();
  env.KITCHEN_PAGES_ENABLED = 'true';
  env.KITCHEN_PAGES_ACCOUNTS = [cook, other].map((p) => p.pubkey).join();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await connect(cook, 'made-up.blog');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('opening a list', () => {
  beforeEach(() => saveList(db, cook.pubkey, 'made-up.blog', [entry(1), entry(2)]));

  it('gives the cook their recipes, never cached', async () => {
    const answer = await ask(GET, cook);
    expect(answer).toMatchObject({ status: 200, state: 'ready', host: 'www.made-up.blog' });
    expect(answer.cache).toBe('no-store');
    expect(answer.recipes.map((r: ListedRecipe) => r.title)).toEqual(['Recipe 1', 'Recipe 2']);
  });

  it('refuses everyone else, staff too', async () => {
    for (const signer of [other, stranger, { sk: staff.sk, pubkey: staff.pubkeys[0] }])
      for (const handler of [GET, DELETE]) {
        const answer = await ask(handler, cook, signer);
        expect(answer.status).toBe(401);
        expect(answer.recipes).toBeUndefined();
      }
    const url = `https://zap.cooking/api/kitchen-page/${cook.pubkey}/blog-list`;
    const unsigned = await GET({
      params: { pubkey: cook.pubkey },
      request: new Request(url),
      platform: platform()
    } as never);
    expect(unsigned.status).toBe(401);
    expect(await ask(GET, other)).toMatchObject({ state: 'none' });
    expect(db.rows('blog_lists')).toHaveLength(1);
  });

  it('isn’t possible while pages are off, or for an account that isn’t allowed', async () => {
    expect((await ask(GET, stranger)).status).toBe(404);
    env.KITCHEN_PAGES_ENABLED = 'false';
    expect((await ask(GET, cook)).status).toBe(404);
  });

  it('isn’t possible once the blog is no longer connected, or another one is', async () => {
    await connect(cook, 'made-up.blog', 0);
    expect(await ask(GET, cook)).toMatchObject({ state: 'disconnected' });
    await connect(cook, 'another.blog');
    const answer = await ask(GET, cook);
    expect(answer).toMatchObject({ state: 'disconnected' });
    expect(answer.recipes).toBeUndefined();
  });

  it('stops 30 days after it was last opened, even if the job hasn’t run', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const day = 86400_000;
    vi.setSystemTime(Date.now() + 29 * day);
    expect(await ask(GET, cook)).toMatchObject({ state: 'ready' });
    vi.setSystemTime(Date.now() + 29 * day);
    expect(await ask(GET, cook)).toMatchObject({ state: 'ready' });
    vi.setSystemTime(Date.now() + 30 * day);
    expect(await ask(GET, cook)).toMatchObject({ state: 'none' });
  });

  it('doesn’t start the 30 days again when nothing was shown', async () => {
    const usedAt = () => db.rows('blog_lists')[0].used_at;
    const loaded = usedAt();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5 * 86400_000);
    await connect(cook, 'made-up.blog', 0);
    await ask(GET, cook);
    await connect(cook, 'another.blog');
    await ask(GET, cook);
    await ask(GET, cook, other);
    expect(usedAt()).toBe(loaded);
    await connect(cook, 'made-up.blog');
    await ask(GET, cook);
    expect(usedAt()).toBe(Math.floor(Date.now() / 1000));
  });

  it('says when it can’t', async () => {
    db.batch = db.prepare = () => {
      throw new Error('down');
    };
    expect(await ask(GET, cook)).toMatchObject({ status: 503, state: 'unavailable' });
    expect(await ask(DELETE, cook)).toMatchObject({ status: 503, state: 'unavailable' });
  });
});

it('a cook can delete their list, and nobody else’s goes', async () => {
  await saveList(db, cook.pubkey, 'made-up.blog', [entry(1)]);
  await saveList(db, other.pubkey, 'other.blog', [entry(2)]);
  expect(await ask(DELETE, cook)).toMatchObject({ status: 200, state: 'none' });
  expect(db.rows('blog_lists').map((r) => r.pubkey)).toEqual([other.pubkey]);
  expect(db.rows('blog_list_recipes').map((r) => r.pubkey)).toEqual([other.pubkey]);
});

describe('loading a list', () => {
  it('keeps what the reader found, exactly, newest first', async () => {
    const page = (name: string, date: string) =>
      `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Recipe',
        name,
        image: 'https://made-up.blog/photo.jpg',
        datePublished: date,
        recipeIngredient: ['1 cup “flour”', "2 cook's eggs"],
        recipeInstructions: [{ '@type': 'HowToStep', text: 'Mix it, then bake it; done.' }]
      })}</script>`;
    const made = (path: string, name: string, date: string) => ({
      url: `https://made-up.blog/${path}/`,
      state: 'read',
      recipes: importPage(readPage(page(name, date)), `https://made-up.blog/${path}/`)
    });
    const found = listedRecipes({
      home: 'https://made-up.blog/',
      pages: [
        made('old', "Cook's old crème", '2020-01-01'),
        { url: 'https://made-up.blog/about/', state: 'not a recipe' },
        { url: 'https://made-up.blog/broken/', state: "couldn't read" },
        made('new', 'New pie', '2024-01-01')
      ]
    });
    expect(found.map((r) => r.title)).toEqual(['New pie', "Cook's old crème", '']);
    expect(await load({ pubkey: cook.pubkey, recipes: found })).toMatchObject({
      status: 200,
      saved: 3,
      elsewhere: 0
    });
    expect(await openList(db, cook.pubkey, 'made-up.blog')).toMatchObject({ recipes: found });
    expect(JSON.stringify([found, db.rows('blog_list_recipes')])).not.toMatch(/flour|bake it/);
  });

  it('drops recipe text it’s sent', async () => {
    const recipe = { ingredients: ['1 cup flour'], directions: ['Bake it.'] };
    const recipes = [{ ...entry(1), recipe, content: 'Bake it.' }];
    expect(await load({ pubkey: cook.pubkey, recipes })).toMatchObject({ saved: 1 });
    expect(await openList(db, cook.pubkey, 'made-up.blog')).toMatchObject({ recipes: [entry(1)] });
    expect(JSON.stringify(db.rows('blog_list_recipes'))).not.toMatch(/flour|Bake/);
  });

  it('replaces the one before', async () => {
    await load({ pubkey: cook.pubkey, recipes: [entry(1), entry(2), entry(3)] });
    await load({ pubkey: cook.pubkey, recipes: [entry(4)] });
    expect(await openList(db, cook.pubkey, 'made-up.blog')).toMatchObject({ recipes: [entry(4)] });
  });

  it('leaves the old one alone when saving fails', async () => {
    await load({ pubkey: cook.pubkey, recipes: [entry(1)] });
    const broken = [{ ...entry(2), title: null }] as never;
    await expect(saveList(db, cook.pubkey, 'made-up.blog', broken)).rejects.toThrow();
    expect(await openList(db, cook.pubkey, 'made-up.blog')).toMatchObject({
      recipes: [entry(1)]
    });
  });

  it('leaves out pages that aren’t on the connected blog', async () => {
    const away = [
      'https://other.blog/recipe/',
      'https://made-up.blog.evil.example/',
      'https://sub.made-up.blog/',
      'javascript:alert(1)//made-up.blog'
    ].map((url) => entry(1, { url }));
    expect(await load({ pubkey: cook.pubkey, recipes: away })).toMatchObject({ status: 409 });
    expect(db.rows('blog_lists')).toEqual([]);
    const mixed = [...away, entry(2, { url: 'https://www.made-up.blog/2' })];
    expect(await load({ pubkey: cook.pubkey, recipes: mixed })).toMatchObject({
      saved: 1,
      elsewhere: 4
    });
  });

  it('leaves out only the very long address, not the whole file', async () => {
    const long = `https://made-up.blog/${'x'.repeat(2000)}`;
    const recipes = [
      entry(1),
      entry(2, { url: long }),
      entry(3, { image: long }),
      entry(4, { title: 'x'.repeat(1500) })
    ];
    expect(await load({ pubkey: cook.pubkey, recipes })).toMatchObject({ saved: 3, elsewhere: 1 });
    expect(await openList(db, cook.pubkey, 'made-up.blog')).toMatchObject({
      recipes: [entry(1), entry(3, { image: '' }), entry(4, { title: 'x'.repeat(1000) })]
    });
  });

  it('is for staff, allowed accounts, connected blogs and real lists only', async () => {
    const good = { pubkey: cook.pubkey, recipes: [entry(1)] };
    expect((await load(good, cook.sk)).status).toBe(403);
    expect((await load({ ...good, pubkey: stranger.pubkey })).status).toBe(400);
    expect((await load({ ...good, pubkey: other.pubkey })).status).toBe(409);
    for (const recipes of [
      undefined,
      [],
      [null],
      [{ ...entry(1), title: 5 }],
      [{ ...entry(1), reasons: 'no' }],
      [{ ...entry(1), publishedAt: 1.5 }]
    ])
      expect((await load({ ...good, recipes })).status).toBe(400);
    expect(
      (await load({ ...good, recipes: [entry(1, { title: 'x'.repeat(1_000_000) })] })).status
    ).toBe(413);
    expect(db.rows('blog_lists')).toEqual([]);
  });
});

describe('what can be a link', () => {
  const own = [
    { title: 'Something else', original: 'http://www.made-up.blog/recipe-1' },
    { title: 'recipe  2' }
  ];

  it('says what’s already here, has the same title, or has no photo', () => {
    const list = [entry(1), entry(2), entry(3), entry(4, { image: '' })];
    expect(linkable(list, own).map((l) => l.about)).toEqual([
      'already-here',
      'same-title',
      '',
      'no-photo'
    ]);
  });

  it('leaves out pages we couldn’t read and second recipes on a page', () => {
    const list = [entry(1), entry(1, { title: 'Its sauce' }), entry(2, { title: '' })];
    expect(linkable(list, []).map((l) => l.title)).toEqual(['Recipe 1']);
  });

  it('gives exactly a title, a photo address and a page address', () => {
    expect(linkable([entry(1)], [])[0]).toEqual({
      about: '',
      title: 'Recipe 1',
      image: 'https://made-up.blog/1.jpg',
      url: 'https://made-up.blog/recipe-1/'
    });
  });
});
