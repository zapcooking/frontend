import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWebSocket, relay, relays } from '$lib/landing/fakeRelay.testutil';
import { DEFAULT_READS_MODERATION } from '$lib/reads/moderationConfig';
import type { NostrEvent } from '$lib/relayCollect';
import { standardRelays } from '$lib/consts';
import {
  loadAllPacks,
  loadAllRecipes,
  loadKitchenPage,
  resetKitchenPagesForTests
} from './kitchenPage.server';
import { NOW, everywhere, testCook } from './testCook.testutil';

const deletionsChecked = vi.hoisted(() => ({ count: 0 }));
vi.mock('nostr-tools/pure', async (original: () => Promise<typeof import('nostr-tools/pure')>) => {
  const real = await original();
  return {
    ...real,
    verifyEvent: (e: Parameters<typeof real.verifyEvent>[0]) => {
      if (e.kind === 5) deletionsChecked.count += 1;
      return real.verifyEvent(e);
    }
  };
});

let cook = testCook();
let moderation = DEFAULT_READS_MODERATION;
const open = async () => {
  const loaded = await loadKitchenPage({ pubkey: cook.pubkey, moderation });
  if (loaded.state !== 'page') throw new Error(loaded.state);
  return loaded.page;
};
const state = async () => (await loadKitchenPage({ pubkey: cook.pubkey, moderation })).state;
const all = () => loadAllRecipes({ pubkey: cook.pubkey, moderation });
const titles = (list: { title: string }[]) => list.map((r) => r.title);
const reqs = () => [...relays.values()].flatMap((r) => r.reqs);
const forged = (e: NostrEvent, change: Partial<NostrEvent>): NostrEvent => ({ ...e, ...change });

beforeEach(() => {
  cook = testCook();
  moderation = DEFAULT_READS_MODERATION;
  relays.clear();
  resetKitchenPagesForTests();
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('whether a cook has a page', () => {
  it('comes from the newest genuine settings', async () => {
    everywhere([
      cook.settings({ page: 'off' }, NOW - 10),
      cook.settings({ page: 'on' }, NOW),
      // Newer, but not signed by the cook.
      forged(cook.settings({ page: 'off' }, NOW + 10), { sig: '0'.repeat(128) }),
      testCook().settings({ page: 'off' }, NOW + 20)
    ]);
    expect(await state()).toBe('page');
  });

  it('is no when it is off, deleted or was never made', async () => {
    everywhere([cook.settings({}, NOW - 5), cook.settings({ page: 'off' })]);
    expect(await state()).toBe('none');

    cook = testCook();
    everywhere([
      cook.settings(),
      cook.sign(5, [['a', `30078:${cook.pubkey}:zapcooking-kitchen-page`]])
    ]);
    expect(await state()).toBe('none');

    cook = testCook();
    everywhere([cook.profile()]);
    expect(await state()).toBe('none');
  });

  it('is unknown, and asked again, when fewer than two relays answer', async () => {
    everywhere([], 'down');
    relay(standardRelays[0], []);
    expect(await state()).toBe('unknown');
    everywhere([cook.settings()]);
    expect(await state()).toBe('page');
  });

  it('does not take nostr.wine’s word for it: it refuses records from non-members', async () => {
    const [nosLol, , primal] = standardRelays;
    const seed = (mode: 'ok' | 'down') => {
      everywhere([]);
      return [nosLol, primal].map((url) => relay(url, [cook.settings(), cook.recipe('a')], mode));
    };
    // The relays with the record are late: wait for one of them.
    for (const r of seed('ok')) r.delayMs = 600;
    expect(await state()).toBe('page');
    // They can't be reached: we don't know, and we don't keep that answer.
    resetKitchenPagesForTests();
    seed('down');
    expect(await state()).toBe('unknown');
    expect((await all()).complete).toBe(false);
    seed('ok');
    expect(await state()).toBe('page');
  });

  it('uses what nostr.wine does have', async () => {
    everywhere([]);
    relay('wss://nostr.wine', [cook.settings(), cook.recipe('a')]);
    expect(await state()).toBe('page');
  });

  it('does not count a relay that refuses to answer', async () => {
    everywhere([], 'closed');
    expect(await state()).toBe('unknown');
  });
});

describe('the first response', () => {
  it('has the profile, featured recipes and packs in the cook’s order', async () => {
    const recipes = ['a', 'b', 'c'].map((d, i) => cook.recipe(d, { at: NOW - i }));
    everywhere([
      cook.settings({
        featured: [cook.recipeAddress('c'), cook.recipeAddress('gone'), cook.recipeAddress('a')],
        collections: [cook.packAddress('two'), cook.packAddress('one')]
      }),
      cook.profile({
        display_name: ' Test Cook ',
        about: 'Hello',
        picture: 'https://image.example/me.jpg',
        banner: 'javascript:alert(1)'
      }),
      cook.pack('one', [cook.recipeAddress('a')]),
      cook.pack('two', [cook.recipeAddress('a'), cook.recipeAddress('b')]),
      cook.pack('not-chosen', [cook.recipeAddress('a')]),
      ...recipes
    ]);
    const page = await open();
    expect(page).toMatchObject({
      displayName: 'Test Cook',
      about: 'Hello',
      picture: 'https://image.example/me.jpg',
      banner: '',
      complete: true
    });
    expect(titles(page.featured)).toEqual(['Recipe c', 'Recipe a']);
    expect(page.collections.map((p) => [p.title, p.recipeCount])).toEqual([
      ['Pack two', 2],
      ['Pack one', 1]
    ]);
    expect(titles(page.recipes)).toEqual(['Recipe a', 'Recipe b', 'Recipe c']);
    // Nothing else is loaded for this cook, so search and muted words need the text now.
    expect([...page.recipes, ...page.featured].every((r) => r.content?.includes('flour'))).toBe(
      true
    );
  });

  it('finds a featured recipe that is older than the first ones', async () => {
    everywhere([
      cook.settings({ featured: [cook.recipeAddress('old')] }),
      cook.recipe('old', { at: NOW - 9999 }),
      ...Array.from({ length: 80 }, (_, i) => cook.recipe(`r${i}`, { at: NOW - i }))
    ]);
    expect(titles((await open()).featured)).toEqual(['Recipe old']);
  });

  it('asks for the same few recipes however many the cook has', async () => {
    everywhere([
      cook.settings({ featured: [cook.recipeAddress('r1'), cook.recipeAddress('r300')] }),
      ...Array.from({ length: 400 }, (_, i) => cook.recipe(`r${i}`, { at: NOW - i }))
    ]);
    const page = await open();
    expect(page.recipes).toHaveLength(24);
    expect(page.recipes.every((r) => r.content === undefined)).toBe(true);
    expect(page.featured.map((r) => r.content?.includes('flour'))).toEqual([true, true]);
    expect(page.complete).toBe(false);
    const asked = reqs().filter((f) => (f.kinds as number[])[0] === 30023);
    // The newest from each relay, and the older featured one by name.
    expect(asked.map((f) => f.limit)).toEqual([60, 18, 60, 18, 60, 18, 60, 18]);
  });

  it('does not wait for a relay that never answers', async () => {
    everywhere([cook.settings(), cook.recipe('a')]);
    relay(standardRelays[3], [], 'hang');
    const started = Date.now();
    expect(titles((await open()).recipes)).toEqual(['Recipe a']);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('says the list is not complete when too few relays answered', async () => {
    everywhere([], 'down');
    relay(standardRelays[0], [cook.settings(), cook.recipe('a')]);
    expect((await open()).complete).toBe(false);
  });
});

describe('which recipes show', () => {
  it('leaves out forged, replaced, deleted, hidden, blocked and unreadable ones', async () => {
    const shown = cook.recipe('shown');
    const removed = cook.recipe('removed-by-id');
    const blocked = cook.recipe('blocked');
    moderation = { ...DEFAULT_READS_MODERATION, blockedEventIds: [blocked.id] };
    everywhere([
      cook.settings(),
      shown,
      forged(cook.recipe('shown', { title: 'Forged', at: NOW + 5 }), { sig: '0'.repeat(128) }),
      testCook().recipe('someone-else'),
      cook.recipe('edited', { title: 'Before', at: NOW - 5 }),
      cook.recipe('edited', { title: 'After' }),
      cook.recipe('blanked', { title: 'Before it was deleted', at: NOW - 5 }),
      cook.recipe('blanked', { tags: [['deleted', 'true']] }),
      removed,
      cook.recipe('removed-by-address'),
      cook.recipe('back-again', { at: NOW + 1 }),
      cook.sign(5, [
        ['e', removed.id],
        ['a', cook.recipeAddress('removed-by-address')],
        ['a', cook.recipeAddress('back-again')]
      ]),
      testCook().sign(5, [['e', shown.id]]),
      cook.recipe('ios-2.3-live-publish-1'),
      blocked,
      cook.sign(
        30023,
        [
          ['d', 'article'],
          ['title', 'An article'],
          ['t', 'food']
        ],
        'Words.'
      ),
      cook.sign(
        30023,
        [
          ['d', 'odd'],
          ['title', 'Not a recipe'],
          ['t', 'zapcooking']
        ],
        'Words.'
      )
    ]);
    const expected = ['After', 'Recipe back-again', 'Recipe shown'];
    expect(titles((await open()).recipes).sort()).toEqual(expected);
    const list = await all();
    expect(titles(list.recipes).sort()).toEqual(expected);
    expect(list.complete).toBe(true);
  });
});

describe('a relay that sends things nobody asked for', () => {
  it('can’t delete or add anything', async () => {
    const recipe = cook.recipe('a');
    const stranger = testCook();
    const bad = everywhere([
      cook.settings(),
      recipe,
      stranger.settings({ page: 'off' }, NOW + 5),
      stranger.recipe('theirs'),
      stranger.sign(5, [
        ['e', recipe.id],
        ['a', cook.recipeAddress('a')]
      ]),
      forged(cook.sign(5, [['a', cook.recipeAddress('a')]]), { sig: '0'.repeat(128) })
    ]);
    for (const r of bad) r.ignoreFilter = true;
    expect(titles((await open()).recipes)).toEqual(['Recipe a']);
    expect(titles((await all()).recipes)).toEqual(['Recipe a']);
  });
});

describe('many old deletions', () => {
  it('are only checked when they name something on the page', async () => {
    deletionsChecked.count = 0;
    everywhere([
      cook.settings(),
      cook.recipe('a'),
      cook.recipe('gone', { at: NOW - 1 }),
      cook.recipe('gone too', { at: NOW - 1 }),
      // One deletion for both is checked once.
      cook.sign(5, [
        ['a', cook.recipeAddress('gone')],
        ['a', cook.recipeAddress('gone too')]
      ]),
      // Deleted long ago, then published again.
      cook.sign(5, [['a', cook.recipeAddress('a')]], '', NOW - 1000),
      ...Array.from({ length: 100 }, (_, i) => cook.sign(5, [['e', String(i).padStart(64, '0')]]))
    ]);
    expect(titles((await open()).recipes)).toEqual(['Recipe a']);
    expect(deletionsChecked.count).toBe(1);
  });
});

describe('every recipe', () => {
  it('is read past a relay’s own limit, newest first by published date', async () => {
    const recipes = Array.from({ length: 130 }, (_, i) =>
      // Imported in one go: the oldest recipes were published to Nostr last.
      cook.recipe(`r${i}`, { at: NOW + i, publishedAt: 1_700_000_000 - i * 86400 })
    );
    everywhere([cook.settings(), ...recipes]);
    const send = FakeWebSocket.prototype.send;
    vi.spyOn(FakeWebSocket.prototype, 'send').mockImplementation(function (
      this: never,
      raw: string
    ) {
      const msg = JSON.parse(raw);
      if (msg[2]?.limit > 50) msg[2].limit = 50;
      return send.call(this, JSON.stringify(msg));
    });
    const list = await all();
    vi.restoreAllMocks();
    expect(list.complete).toBe(true);
    expect(titles(list.recipes)).toEqual(recipes.map((_, i) => `Recipe r${i}`));
    expect(list.recipes[0].content).toContain('flour');
    // The page opens in the right order from then on.
    expect(titles((await open()).recipes)[0]).toBe('Recipe r0');
  });

  it('joins what different relays have', async () => {
    everywhere([], 'ok');
    relay(standardRelays[0], [cook.recipe('a')]);
    relay(standardRelays[1], [cook.recipe('b', { at: NOW - 1 })]);
    expect(titles((await all()).recipes)).toEqual(['Recipe a', 'Recipe b']);
  });

  it('is marked incomplete, and not reused, when relays fail', async () => {
    everywhere([], 'down');
    relay(standardRelays[0], [cook.recipe('a')]);
    const part = await all();
    expect([titles(part.recipes), part.complete]).toEqual([['Recipe a'], false]);
    everywhere([cook.recipe('a'), cook.recipe('b', { at: NOW - 1 })]);
    const whole = await all();
    expect([titles(whole.recipes), whole.complete]).toEqual([['Recipe a', 'Recipe b'], true]);
  });

  it('works for the next reader when the first one leaves', async () => {
    // Cloudflare drops a reader's work when they leave: it never finishes or fails.
    everywhere([cook.settings(), cook.recipe('a')], 'hang');
    // Not open(): that throws once this one times out, seconds after the test is over.
    void state();
    void all();
    everywhere([cook.settings(), cook.recipe('a')]);
    expect(titles((await open()).recipes)).toEqual(['Recipe a']);
    expect(titles((await all()).recipes)).toEqual(['Recipe a']);
  });

  it('is read once, then reused', async () => {
    everywhere([cook.recipe('a')]);
    await all();
    const before = reqs().length;
    await all();
    expect(reqs()).toHaveLength(before);
    expect(reqs().filter((f) => (f.kinds as number[])[0] === 5)).toHaveLength(4);
  });

  it('says when more share one moment than a relay can send', async () => {
    // 620 at the same second, and some older: only 500 of the 620 can ever be asked for.
    const same = Array.from({ length: 620 }, (_, i) => cook.recipe(`s${i}`));
    const older = [cook.recipe('old', { at: NOW - 50 }), cook.recipe('older', { at: NOW - 60 })];
    everywhere([...same, ...older]);
    const list = await all();
    expect(list.complete).toBe(false);
    expect(list.recipes).toHaveLength(502);
    expect(titles(list.recipes).slice(-2)).toEqual(['Recipe old', 'Recipe older']);
  }, 60_000);

  it('is complete when a whole small import shares one moment', async () => {
    everywhere(Array.from({ length: 60 }, (_, i) => cook.recipe(`s${i}`)));
    const list = await all();
    expect([list.recipes.length, list.complete]).toEqual([60, true]);
  });
});

describe('an address too long to link to', () => {
  it('leaves out that recipe or pack, and nothing else', async () => {
    const long = 'x'.repeat(6000);
    // The longest one a link can hold, counted in bytes.
    const longest = 'é'.repeat(127) + 'x';
    everywhere([
      cook.settings({
        featured: [cook.recipeAddress(long), cook.recipeAddress('a')],
        collections: [cook.packAddress('y'.repeat(300)), cook.packAddress('one')]
      }),
      cook.recipe('a'),
      cook.recipe(long, { title: 'Long' }),
      cook.recipe(`${longest}x`, { title: 'Just too long' }),
      cook.recipe(longest, { title: 'Longest', at: NOW - 1 }),
      cook.pack('one', [cook.recipeAddress('a')]),
      cook.pack('y'.repeat(300), [cook.recipeAddress('a')])
    ]);
    const page = await open();
    expect(titles(page.featured)).toEqual(['Recipe a']);
    expect(titles(page.recipes)).toEqual(['Recipe a', 'Longest']);
    expect(titles(page.collections)).toEqual(['Pack one']);
    expect(titles((await all()).recipes)).toEqual(['Recipe a', 'Longest']);
  });
});

describe('a cook who has just saved', () => {
  afterEach(() => vi.useRealTimers());
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('sees the change when they ask for a fresh page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    everywhere([cook.settings(), cook.recipe('a')]);
    expect((await open()).featured).toEqual([]);
    everywhere([cook.settings({ featured: [cook.recipeAddress('a')] }, NOW + 1), cook.recipe('a')]);
    later(3000);
    expect((await open()).featured).toEqual([]);
    const fresh = () => loadKitchenPage({ pubkey: cook.pubkey, moderation }, { fresh: true });
    expect(await fresh()).toMatchObject({ page: { featured: [{ title: 'Recipe a' }] } });
    // Everyone gets it from then on, and asking again at once doesn't ask the relays again.
    expect(titles((await open()).featured)).toEqual(['Recipe a']);
    const before = reqs().length;
    await fresh();
    expect(reqs()).toHaveLength(before);
  });

  it('isn’t told for a minute that there is no page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    everywhere([cook.settings({ page: 'off' })]);
    expect(await state()).toBe('none');
    everywhere([cook.settings({}, NOW + 1)]);
    later(6000);
    expect(await state()).toBe('page');
  });
});

describe('every pack', () => {
  it('is the ones the page could show', async () => {
    everywhere([
      cook.pack('one', [cook.recipeAddress('a')]),
      cook.pack('empty', []),
      cook.pack('gone', [cook.recipeAddress('a')]),
      cook.sign(5, [['a', cook.packAddress('gone')]]),
      testCook().pack('theirs', [cook.recipeAddress('a')])
    ]);
    const packs = () => loadAllPacks({ pubkey: cook.pubkey, moderation });
    const found = await packs();
    expect([titles(found.packs), found.complete]).toEqual([['Pack one'], true]);
    everywhere([], 'down');
    expect((await packs()).complete).toBe(false);
  });
});
