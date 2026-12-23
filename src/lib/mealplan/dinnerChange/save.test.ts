import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { relay, type StoredEvent } from './testRelay';

const ME = 'a'.repeat(64);

// The events here aren't signed, so they can't be passed to other tabs.
Reflect.deleteProperty(globalThis, 'BroadcastChannel');
vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const { relay } = await import('./testRelay');
  const ndk = {
    signer: {},
    fetchEvents: async (filter: { kinds: number[]; '#d'?: string[] }) =>
      new Set(
        [...relay.events.values()].filter(
          (e) =>
            relay.online &&
            filter.kinds.includes(e.kind) &&
            (!filter['#d'] || e.tags.some((t) => t[0] === 'd' && filter['#d']!.includes(t[1])))
        )
      )
  };
  return {
    userPublickey: writable('a'.repeat(64)),
    ndk: writable(ndk),
    ndkReady: Promise.resolve()
  };
});
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => {
  const { relay } = await import('./testRelay');
  const { userPublickey } = await import('$lib/nostr');
  const { get } = await import('svelte/store');
  class NDKEvent {
    kind = 0;
    content = '';
    tags: string[][] = [];
    created_at?: number;
    pubkey = '';
    id = 'id';
    async sign() {
      this.pubkey = get(userPublickey);
      this.created_at ??= Math.floor(Date.now() / 1000);
    }
    async publish() {
      await relay.publish(this as unknown as import('./testRelay').StoredEvent);
      return new Set();
    }
  }
  return { ...(await original()), NDKEvent };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
const askSigner = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$lib/encryptionService', () => ({
  encrypt: async (_: string, text: string) => {
    await askSigner();
    return { ciphertext: text, method: 'nip44' };
  },
  decrypt: async (_: string, text: string) => {
    if (text.startsWith('LOCKED')) throw new Error('denied');
    return text;
  },
  detectEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/extensionRestore', () => ({ whenExtensionRestored: async () => {} }));
vi.mock('$lib/signerConnected', () => ({ isSignerConnected: () => true }));
vi.mock('$lib/services/relayRecheck', () => ({
  readCurrent: async (
    _ndk: unknown,
    _pubkey: string,
    filter: { kinds: number[]; '#d'?: string[] }
  ) => {
    if (!relay.online) return { status: 'unconfirmed' };
    return {
      status: 'confirmed',
      events: new Map(
        [...relay.events].filter(
          ([d, e]) => filter.kinds.includes(e.kind) && (!filter['#d'] || filter['#d'].includes(d))
        )
      )
    };
  }
}));
vi.mock('$lib/services/ownRecords', () => ({
  readOwnRecords: vi.fn(
    async (_ndk: unknown, _pubkey: string, kind: number, options?: { dTags?: string[] }) => ({
      events: [...relay.events]
        .filter(([d]) => !options?.dTags || options.dTags.includes(d))
        .map(([, event]) => event)
        .filter((e) => relay.online && e.kind === kind),
      complete: relay.online,
      enough: relay.online,
      silent: [],
      deletedAt: new Map()
    })
  )
}));
vi.mock('$lib/stores/pantryStore', async () => {
  const { writable } = await import('svelte/store');
  return {
    pantryStore: { load: vi.fn() },
    pantryItems: writable([]),
    pantryInitialized: writable(true)
  };
});

const { userPublickey } = await import('$lib/nostr');
const { pantryItems } = await import('$lib/stores/pantryStore');
const { plannerStore } = await import('$lib/stores/plannerStore');
const { groceryStore, LockedListError } = await import('$lib/stores/groceryStore');
const { dinnerChangesFlag } = await import('./flag');
const { dinnerChangeDeps } = await import('./deps');
const { askAgain } = await import('$lib/askAgain');
const { approve, openReview } = await import('./save');
const { rowsOnAtStart, carryChoices } = await import('./review');
const { progressAfter, resultText, rowText, stayingText } = await import('./copy');
const { buildGrocerySnapshot } = await import('$lib/grocery/requirements');
const { rowsFromRecipeLines } = await import('$lib/mealplan/groceryGeneration');
const { parseIngredient } = await import('$lib/utils/ingredientParser');
type ApprovalResult = import('./save').ApprovalResult;
type DinnerReview = import('./review').DinnerReview;
type NewDinner = import('./review').NewDinner;

const WEEK = '2026-W51';
const PLAN = `mealplan-${WEEK}`;
const LIST = 'grocery-list1';
const address = (name: string) => `30023:${'b'.repeat(64)}:${name}`;
const RECIPES = {
  cod: ['2 onions', '1 lb cod', '2 tbsp harissa'],
  soup: ['1 onion', '3 carrots'],
  beef: ['1 onion', '1 lb beef', '8 oz green beans']
};
const beef: NewDinner = {
  a: address('beef'),
  title: 'Cumin Beef Stir-Fry',
  servings: '4',
  lines: RECIPES.beef
};

const recipe = (name: string, title: string) => ({ type: 'recipe', a: address(name), title });

function plan() {
  return {
    schemaVersion: 1,
    week: WEEK,
    days: {
      tue: {
        slots: { dinner: recipe('cod', 'Cod With Harissa Butter') },
        notes: 'Guests at 7',
        mood: 'x'
      },
      wed: { slots: { lunch: { type: 'text', text: 'Leftovers', via: 'phone' } } },
      thu: { slots: { dinner: recipe('soup', 'Carrot Soup') } }
    } as Record<string, any>,
    notes: 'Use the freezer',
    theme: { colour: 'red' },
    createdAt: 100,
    updatedAt: 100
  };
}

const coffee = {
  id: 'coffee',
  name: 'Coffee',
  quantity: '1 bag',
  category: 'beverages',
  checked: false,
  addedAt: 5,
  normalizedName: 'coffee',
  origin: 'manual'
};

/** The list Add Week makes for this plan, plus Coffee added by hand. */
function list(p = plan()) {
  const occurrences = Object.entries(p.days).flatMap(([day, d]) =>
    Object.entries((d as any).slots ?? {}).flatMap(([slot, s]: [string, any]) =>
      s.type === 'recipe'
        ? [
            {
              a: s.a,
              title: s.title,
              occurrenceId: `${day}:${slot}`,
              lines: RECIPES[s.a.split(':')[2] as keyof typeof RECIPES]
            }
          ]
        : []
    )
  );
  const built = buildGrocerySnapshot(rowsFromRecipeLines(occurrences), [], { sourceWeekId: WEEK });
  return {
    id: 'list1',
    title: 'Groceries',
    items: [
      ...built.toBuy.map((r, i) => ({
        id: `i-${r.normalizedName}`,
        name: r.name,
        quantity: r.quantity,
        category: r.category,
        checked: false,
        recipeId: r.sources[0].recipeId,
        addedAt: i,
        normalizedName: r.normalizedName,
        ...(r.unit ? { unit: r.unit } : {}),
        origin: 'recipe',
        sources: r.sources
      })),
      coffee
    ] as any[],
    sourceWeekId: WEEK,
    stats: built.stats,
    createdAt: 100,
    updatedAt: 100
  };
}

function seed(d: string, payload: any, createdAt = 1000) {
  const links: string[] = [
    ...new Set<string>(
      (payload.items ?? []).flatMap((i: any) => (i.sources ?? []).map((s: any) => s.recipeId))
    )
  ];
  relay.put({
    kind: 30078,
    pubkey: ME,
    content: JSON.stringify(payload),
    tags: [['d', d], ...links.map((a) => ['a', a])],
    created_at: createdAt
  });
}

async function start(p = plan(), l: any = list(p)) {
  seed(PLAN, p);
  if (l) seed(LIST, l);
  await plannerStore.ensureWeek(WEEK);
  await groceryStore.load();
}

const deps = dinnerChangeDeps();
let next: NewDinner = beef;
let planned: number | null = 4;
const choice = () => ({ weekId: WEEK, day: 'tue' as const, next, planned });

async function open(): Promise<DinnerReview> {
  const review = await openReview(deps, choice());
  if (!review || review === 'locked') throw new Error('not confirmed');
  return review;
}
const go = (
  review: DinnerReview,
  on: ReadonlySet<string> = rowsOnAtStart(review),
  onDinnerSaved?: () => void
) => approve(deps, { account: ME, choice: choice(), review, on, onDinnerSaved });

/** A grocery list, maybe this week's, that the signer can't unlock. */
function lockAnother() {
  seed('grocery-other', {});
  relay.events.get('grocery-other')!.content = 'LOCKED';
}

const savedList = () => relay.payload(LIST);
const item = (name: string) => savedList().items.find((i: any) => i.name.toLowerCase() === name);
const tue = () => relay.payload(PLAN).days.tue.slots.dinner;
const without = (review: DinnerReview, name: string) =>
  new Set(
    [...rowsOnAtStart(review)].filter(
      (k) => review.rows.find((r) => r.key === k)!.name.toLowerCase() !== name
    )
  );
/** Text of each row, without the order inside a group. */
const texts = (review: DinnerReview) => review.rows.map((r) => `${r.group} ${rowText(r)}`).sort();

/** What the grocery list page does when it opens: a sync with no planner edit behind it. */
async function openList() {
  await plannerStore.ensureWeek(WEEK);
  const week = get(plannerStore).weeks[WEEK];
  if (week.status === 'ok') groceryStore.syncMealPlanSources(WEEK, week.plan);
  await groceryStore.settle('list1');
}

/** A later edit to Thursday in the planner, then opening the grocery list. */
async function laterEdits() {
  plannerStore.setSlot(WEEK, 'thu', 'dinner', { type: 'text', text: 'Eating out' });
  await plannerStore.settle(WEEK);
  await groceryStore.settle('list1');
  await openList();
}

async function reload() {
  plannerStore.clear();
  groceryStore.clear();
  await plannerStore.ensureWeek(WEEK);
  await groceryStore.load();
}

beforeEach(() => {
  relay.reset();
  (userPublickey as any).set(ME);
  (pantryItems as any).set([]);
  plannerStore.clear();
  groceryStore.clear();
  dinnerChangesFlag.set(true);
  next = beef;
  planned = 4;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('changing one dinner', () => {
  it('1, 2, 4: changes only that slot, and the list ends up as reviewed', async () => {
    await start();
    const review = await open();
    expect(texts(review)).toEqual([
      'add Beef: 1 lb',
      'add Green Beans: 8 oz',
      'change Onions: 3 → 2',
      'remove Cod: 1 lb',
      'remove Harissa: 2 tbsp'
    ]);
    const result = await go(review);
    expect(result.status).toBe('saved');
    expect(resultText(review, result as any)).toBe(
      'Tuesday’s dinner is changed, and 5 groceries are updated.'
    );

    const expected: any = plan();
    expected.days.tue.slots.dinner = { type: 'recipe', a: beef.a, title: beef.title };
    const after = relay.payload(PLAN);
    expect(after).toEqual({ ...expected, updatedAt: after.updatedAt });

    const items = savedList().items;
    expect(items.map((i: any) => `${i.name} ${i.quantity}`).sort()).toEqual([
      'Beef 1 lb',
      'Carrots 3',
      'Coffee 1 bag',
      'Green Beans 8 oz',
      'Onions 2'
    ]);
    expect(items.find((i: any) => i.id === 'coffee')).toEqual(coffee);
    expect(relay.published).toHaveLength(2);
    // The stores show what was saved.
    expect(get(groceryStore).lists[0].items).toEqual(items);
  });

  it('keeps fields on the list that this version doesn’t know', async () => {
    const l: any = { ...list(), futureList: 1 };
    const onions = l.items.find((i: any) => i.name === 'Onions');
    onions.futureItem = 2;
    for (const s of onions.sources) s.futureSource = s.occurrenceId;
    await start(plan(), l);
    expect((await go(await open())).status).toBe('saved');
    expect(savedList().futureList).toBe(1);
    expect(item('onions')).toMatchObject({ quantity: '2', futureItem: 2 });
    const kept = (at: string) =>
      item('onions').sources.find((s: any) => s.occurrenceId === at).futureSource;
    expect(kept('thu:dinner')).toBe('thu:dinner');
    // Tuesday's share is another recipe's now.
    expect(kept('tue:dinner')).toBeUndefined();
  });

  it('3: reviewing saves nothing and leaves both stores alone', async () => {
    await start();
    const before = JSON.stringify([get(plannerStore), get(groceryStore)]);
    await open();
    expect(relay.published).toHaveLength(0);
    expect(JSON.stringify([get(plannerStore), get(groceryStore)])).toBe(before);
  });

  it('4: a hand-added item with the same name stays, next to a separate row', async () => {
    const l = list();
    const mine = { ...coffee, id: 'mine', name: 'Green beans', normalizedName: 'green bean' };
    l.items.push(mine);
    await start(plan(), l);
    await go(await open());
    const beans = savedList().items.filter((i: any) => /green beans/i.test(i.name));
    expect(beans).toHaveLength(2);
    expect(beans.find((i: any) => i.id === 'mine')).toEqual(mine);
  });

  it('5: a checked-off item stays, checked, through later edits', async () => {
    const l = list();
    const cod = l.items.find((i) => i.name === 'Cod');
    cod.checked = true;
    await start(plan(), l);
    const review = await open();
    expect(review.staying.map(stayingText)).toContain('Cod: 1 lb. Already checked off.');
    await go(review);
    const saved = item('cod');
    expect(saved).toMatchObject({ checked: true, quantity: '1 lb', sources: cod.sources });
    await laterEdits();
    expect(item('cod')).toEqual(saved);
  });

  it('6: needing more of a checked-off item is offered, and starts off', async () => {
    const l = list();
    l.items.find((i) => i.name === 'Onions').checked = true;
    const before = l.items.find((i) => i.name === 'Onions');
    next = { ...beef, lines: ['3 onions', '1 lb beef'] };
    await start(plan(), l);
    const review = await open();
    const row = review.rows.find((r) => r.group === 'more')!;
    expect(rowText(row)).toBe('Onions: you checked off 3, and now need 4.');
    expect(rowsOnAtStart(review).has(row.key)).toBe(false);
    await go(review);
    expect(item('onions')).toEqual(before);
  });

  it('6: turning that row on puts it back on the list, unchecked', async () => {
    const l = list();
    l.items.find((i) => i.name === 'Onions').checked = true;
    next = { ...beef, lines: ['3 onions', '1 lb beef'] };
    await start(plan(), l);
    const review = await open();
    await go(review, new Set(review.rows.map((r) => r.key)));
    expect(item('onions')).toMatchObject({ quantity: '4', checked: false });
  });

  it('6: a checked-off item that is still enough stays as it is', async () => {
    const l = list();
    l.items.find((i) => i.name === 'Onions').checked = true;
    await start(plan(), l);
    const review = await open();
    expect(review.rows.some((r) => /onion/i.test(r.name))).toBe(false);
    await go(review);
    expect(item('onions')).toMatchObject({ quantity: '3', checked: true });
  });

  it('7: a row turned off stays through later edits, reopening and reloading', async () => {
    await start();
    const review = await open();
    await go(review, without(review, 'harissa'));
    await laterEdits();
    await reload();
    await laterEdits();
    expect(item('harissa')).toMatchObject({ quantity: '2 tbsp', checked: false });
    expect(item('cod')).toBeUndefined();
    // Onions was approved, so it still follows the plan: Thursday's share is gone.
    expect(item('onions')).toMatchObject({ quantity: '1' });
  });

  it('7: Change dinner only keeps every row through later edits', async () => {
    await start();
    const review = await open();
    const result = await go(review, new Set());
    expect(resultText(review, result as any)).toBe(
      'Tuesday’s dinner is changed. Your grocery list is the same.'
    );
    expect(tue().a).toBe(beef.a);
    await laterEdits();
    const names = savedList().items.map((i: any) => `${i.name} ${i.quantity}`);
    for (const kept of ['Cod 1 lb', 'Harissa 2 tbsp', 'Onions 3']) expect(names).toContain(kept);
    expect(names.some((n: string) => /beef/i.test(n))).toBe(false);
  });

  it('7: a kept row can be given back to the same dinner later', async () => {
    await start();
    const first = await open();
    await go(first, without(first, 'harissa'));
    next = { a: address('cod'), title: 'Cod', servings: '4', lines: RECIPES.cod };
    const back = await open();
    expect(back.rows.some((r) => /harissa/i.test(r.name))).toBe(false);
    await go(back);
    expect(savedList().items.filter((i: any) => /harissa/i.test(i.name))).toHaveLength(1);
    expect(item('harissa')).toMatchObject({ quantity: '2 tbsp' });
    expect(item('harissa').sources.map((s: any) => s.occurrenceId)).toEqual(['tue:dinner']);
  });

  it('8: the same recipe on another day keeps its share', async () => {
    const p = plan();
    p.days.fri = { slots: { dinner: recipe('cod', 'Cod With Harissa Butter') } };
    await start(p);
    const review = await open();
    expect(texts(review)).toEqual([
      'add Beef: 1 lb',
      'add Green Beans: 8 oz',
      'change Cod: 2 lb → 1 lb',
      'change Harissa: 4 tbsp → 2 tbsp',
      'change Onions: 5 → 4'
    ]);
    await go(review);
    expect(relay.events.get(LIST)!.tags).toContainEqual(['a', address('cod')]);
  });

  it('9: items without source details are never touched, and say why', async () => {
    const l = list();
    for (const i of l.items) delete i.sources;
    await start(plan(), l);
    const review = await open();
    const said = review.staying.map(stayingText);
    expect(said).toContain(
      'Onions: 3. Edited elsewhere, so check this one yourself. The new dinner needs 1.'
    );
    expect(said).toContain('Cod: 1 lb. Edited elsewhere, so check this one yourself.');
    expect(texts(review)).toEqual(['add Beef: 1 lb', 'add Green Beans: 8 oz']);
    await go(review);
    await laterEdits();
    for (const before of l.items) {
      expect(savedList().items.find((i: any) => i.id === before.id)).toEqual(before);
    }
  });

  it('keeps items added from a recipe page', async () => {
    const l = list();
    const own = {
      ...l.items.find((i) => i.name === 'Onions'),
      id: 'page',
      name: 'Beef',
      normalizedName: 'beef',
      quantity: '2 lb',
      sources: [{ recipeId: address('stew'), occurrenceId: 'recipe:stew', quantity: '2 lb' }]
    };
    l.items.push(own);
    await start(plan(), l);
    await go(await open());
    const beefs = savedList().items.filter((i: any) => i.name === 'Beef');
    expect(beefs.map((i: any) => i.quantity).sort()).toEqual(['1 lb', '2 lb']);
    expect(beefs.find((i: any) => i.id === 'page').sources).toEqual(own.sources);
  });

  it('adds up an ingredient the recipe lists twice', async () => {
    next = { ...beef, lines: ['1 onion', '2 onions, sliced', '1 lb beef'] };
    await start();
    expect(texts(await open())).toContain('change Onions: 3 → 4');
  });

  it('says an item stays only when the new dinner needs it', async () => {
    const l = list();
    const source = (day: string, name: string) => ({
      recipeId: address(name),
      occurrenceId: `${day}:dinner`,
      quantity: '',
      originalName: 'salt'
    });
    l.items.push({
      ...l.items[0],
      id: 'salt',
      name: 'Salt',
      quantity: '',
      unit: undefined,
      normalizedName: 'salt',
      sources: [source('tue', 'cod'), source('thu', 'soup')]
    });
    await start(plan(), l);
    expect((await open()).staying).toEqual([]);
    next = { ...beef, lines: ['3 carrots', 'salt', '2 onions'] };
    const review = await open();
    expect(review.staying.map(stayingText).sort()).toEqual([
      'Onions: 3. The new dinner needs it too, and the amount stays the same.',
      'Salt. The new dinner needs it too.'
    ]);
  });

  it('shows pantry matches without a checkbox', async () => {
    (pantryItems as any).set([
      { name: 'green beans', normalizedName: 'green bean', quantity: '', unit: '', isStaple: false }
    ]);
    await start();
    const review = await open();
    expect(review.inKitchen).toEqual([{ name: 'Green Beans', quantity: '8 oz' }]);
    expect(review.rows.some((r) => r.name === 'Green Beans')).toBe(false);
    await go(review);
    expect(savedList().pantryCovered).toHaveLength(1);
  });
});

describe('checking before saving', () => {
  it('10: keeps another device’s change to a different day', async () => {
    await start();
    const review = await open();
    relay.edit(PLAN, (p) => (p.days.thu.slots.dinner = recipe('pie', 'Pie')));
    relay.edit(LIST, (l) => l.items.push({ ...coffee, id: 'tea', name: 'Tea' }));
    expect((await go(review)).status).toBe('saved');
    expect(relay.payload(PLAN).days.thu.slots.dinner).toEqual(recipe('pie', 'Pie'));
    expect(tue().a).toBe(beef.a);
    expect(item('tea')).toBeDefined();
  });

  it('11: the dinner changed elsewhere: saves nothing and shows the latest', async () => {
    await start();
    const review = await open();
    relay.edit(PLAN, (p) => (p.days.tue.slots.dinner = recipe('soup', 'Carrot Soup')));
    const result = await go(review);
    expect(result.status).toBe('changed');
    expect(relay.published).toHaveLength(0);
    if (result.status !== 'changed') return;
    expect(result.review.replaced).toEqual(recipe('soup', 'Carrot Soup'));
  });

  it('11: a grocery checked off elsewhere: saves nothing, keeps the other choices', async () => {
    await start();
    const review = await open();
    const on = without(review, 'cod');
    relay.edit(LIST, (l) => (l.items.find((i: any) => i.name === 'Harissa').checked = true));
    const result = await go(review, on);
    expect(result.status).toBe('changed');
    expect(relay.published).toHaveLength(0);
    if (result.status !== 'changed') return;
    expect(result.review.staying.map(stayingText)).toContain(
      'Harissa: 2 tbsp. Already checked off.'
    );
    const carried = carryChoices(review, on, result.review);
    expect(result.review.rows.filter((r) => !carried.has(r.key)).map((r) => r.name)).toEqual([
      'Cod'
    ]);
    expect((await go(result.review, carried)).status).toBe('saved');
    expect(item('harissa')).toMatchObject({ checked: true });
  });

  it('11: a changed amount also counts', async () => {
    await start();
    const review = await open();
    relay.edit(LIST, (l) => (l.items.find((i: any) => i.name === 'Harissa').quantity = '5 tbsp'));
    expect((await go(review)).status).toBe('changed');
    expect(relay.published).toHaveLength(0);
  });

  const unsure: Array<[string, () => void]> = [
    ['offline or timed out', () => (relay.online = false)],
    ['the week can’t be unlocked', () => (relay.events.get(PLAN)!.content = 'LOCKED')],
    ['the list can’t be unlocked', () => (relay.events.get(LIST)!.content = 'LOCKED')],
    ['no plan found for the week', () => relay.events.delete(PLAN)],
    ['the list isn’t found', () => relay.events.delete(LIST)],
    ['an older week than the one already seen', () => (relay.events.get(PLAN)!.created_at = 999)],
    ['an older list than the one already seen', () => (relay.events.get(LIST)!.created_at = 999)],
    ['a week from a newer app', () => relay.edit(PLAN, (p) => (p.schemaVersion = 2))]
  ];
  for (const [name, breakIt] of unsure) {
    it(`12: ${name}: saves nothing`, async () => {
      await start();
      const review = await open();
      const before = JSON.stringify(get(plannerStore).weeks);
      breakIt();
      const result = await go(review);
      expect(result).toEqual({ status: 'unconfirmed' });
      expect(resultText(review, result as any)).toBe(
        'Couldn’t check for newer changes. Nothing was changed.'
      );
      expect(relay.published).toHaveLength(0);
      expect(JSON.stringify(get(plannerStore).weeks)).toBe(before);
    });
  }

  it('12: a list that can’t be unlocked isn’t “no list yet”', async () => {
    await start(plan(), null);
    lockAnother();
    expect(await openReview(deps, choice())).toBe('locked');
  });

  it('12: a locked list doesn’t matter when this week’s was found', async () => {
    await start();
    lockAnother();
    expect((await open()).groceries).toBe('ready');
  });

  it('continuing without a locked list changes the dinner only, and nothing else', async () => {
    await start(plan(), null);
    lockAnother();
    for (let i = 0; i < 2; i++) {
      expect(await openReview(i ? dinnerChangeDeps(askAgain()) : deps, choice())).toBe('locked');
      expect(get(groceryStore).canSkipLocked).toBe(i > 0);
    }
    groceryStore.continueWithoutLocked('dinner', WEEK);
    const review = await open();
    expect(review).toMatchObject({ groceries: 'locked', rows: [] });
    expect((await go(review)).status).toBe('saved');
    expect(tue().a).toBe(beef.a);
    expect([...relay.events.keys()].sort()).toEqual(['grocery-other', PLAN]);
    expect(relay.events.get('grocery-other')!.content).toBe('LOCKED');

    // Add Week is a different question, so it still waits and asks for itself.
    await expect(groceryStore.readyForWeek(WEEK)).rejects.toBeInstanceOf(LockedListError);
    expect(groceryStore.mayBeLocked(WEEK)).toBe(true);
  });

  it('asks again when the locked list turns out to be this week’s', async () => {
    await start(plan(), null);
    lockAnother();
    for (let i = 0; i < 2; i++) {
      await openReview(i ? dinnerChangeDeps(askAgain()) : deps, choice());
    }
    groceryStore.continueWithoutLocked('dinner', WEEK);
    const review = await open();
    seed(LIST, list(), 1001);
    relay.events.delete('grocery-other');
    const result = await go(review);
    expect(result.status).toBe('changed');
    expect(tue().a).toBe(address('cod'));
  });

  it('saves a pending edit first, and stops when that fails', async () => {
    await start();
    const review = await open();
    plannerStore.setDayNotes(WEEK, 'thu', 'Bring bread');
    relay.failures.push('refuse');
    expect((await go(review)).status).toBe('unconfirmed');
    expect(tue().a).toBe(address('cod'));
    expect((await go(review)).status).toBe('saved');
    expect(relay.payload(PLAN).days.thu.notes).toBe('Bring bread');
    expect(tue().a).toBe(beef.a);
  });
});

describe('saving', () => {
  it('13: the dinner doesn’t save: the old dinner shows and groceries are the same', async () => {
    await start();
    const review = await open();
    const picked = vi.fn();
    relay.failures.push('refuse');
    const result = await go(review, undefined, picked);
    expect(resultText(review, result as any)).toBe('Couldn’t save. Nothing was changed.');
    expect(relay.published).toHaveLength(0);
    expect(picked).not.toHaveBeenCalled();
    const week = get(plannerStore).weeks[WEEK];
    expect(week.status === 'ok' && week.plan.days.tue!.slots!.dinner).toEqual(
      plan().days.tue.slots.dinner
    );
    expect((await go(review, undefined, picked)).status).toBe('saved');
    expect(picked).toHaveBeenCalledTimes(1);
  });

  it('13: the groceries don’t save: Try again updates them once', async () => {
    await start();
    const review = await open();
    relay.failures.push('ok', 'refuse');
    const result = await go(review);
    expect(resultText(review, result as any)).toBe(
      'Tuesday’s dinner is changed, but your groceries weren’t updated.'
    );
    expect(relay.published).toHaveLength(1);
    expect((await go(review)).status).toBe('saved');
    expect(relay.published).toHaveLength(2);
    expect(item('onions').quantity).toBe('2');
    // And again after that changes nothing more.
    expect((await go(review)).status).toBe('saved');
    expect(relay.published).toHaveLength(2);
  });

  describe('13: the groceries don’t save and the cook closes', () => {
    /** Harissa turned off, the dinner saved, the groceries refused, then closed. */
    async function failAndClose() {
      const l: any = list();
      l.pantryCovered = [
        {
          name: 'Butter',
          normalizedName: 'butter',
          quantity: '1 stick',
          category: 'dairy',
          sources: [
            {
              recipeId: address('cod'),
              recipeTitle: 'Cod',
              occurrenceId: 'tue:dinner',
              quantity: '1 stick',
              originalName: 'butter'
            }
          ]
        }
      ];
      await start(plan(), l);
      const before = savedList();
      const review = await open();
      relay.failures.push('ok', 'refuse');
      expect((await go(review, without(review, 'harissa'))).status).toBe('groceries-not-saved');
      expect(tue().a).toBe(beef.a);
      return { before, review };
    }
    const amounts = () => savedList().items.map((i: any) => `${i.name} ${i.quantity}`);
    const oldDinner = ['Cod 1 lb', 'Harissa 2 tbsp'];

    it('every old-dinner row stays after editing Thursday, opening the list and reloading', async () => {
      await failAndClose();
      for (const again of [laterEdits, reload, openList, laterEdits, openList]) {
        await again();
        for (const row of oldDinner) expect(amounts()).toContain(row);
        // The old dinner's 2 stay. Only Thursday's 1, which the cook took off the plan, goes.
        expect(amounts()).toContain('Onions 2');
        expect(savedList().pantryCovered).toHaveLength(1);
      }
      expect(amounts()).toEqual(['Cod 1 lb', 'Harissa 2 tbsp', 'Onions 2', 'Coffee 1 bag']);
    });

    it('only opening the list or reloading changes and saves nothing', async () => {
      const { before } = await failAndClose();
      const saves = relay.published.length;
      await openList();
      await reload();
      await openList();
      expect(savedList()).toEqual(before);
      expect(relay.published).toHaveLength(saves);
    });

    it('holds when Thursday is edited before the lists are loaded', async () => {
      await failAndClose();
      plannerStore.clear();
      groceryStore.clear();
      await plannerStore.ensureWeek(WEEK);
      plannerStore.setSlot(WEEK, 'thu', 'dinner', { type: 'text', text: 'Eating out' });
      await groceryStore.settleSync();
      await groceryStore.settle('list1');
      expect(amounts()).toEqual(['Cod 1 lb', 'Harissa 2 tbsp', 'Onions 2', 'Coffee 1 bag']);
    });

    it('a later change to that dinner offers to remove them, and then they go', async () => {
      await failAndClose();
      await laterEdits();
      await reload();
      next = { a: address('pie'), title: 'Pie', servings: '4', lines: ['1 pie crust'] };
      const review = await open();
      expect(texts(review).filter((t) => t.startsWith('remove'))).toEqual([
        'remove Cod: 1 lb',
        'remove Harissa: 2 tbsp',
        'remove Onions: 2'
      ]);
      await go(review);
      expect(amounts().some((a: string) => /cod|harissa|onion/i.test(a))).toBe(false);
    });
  });

  it('13: the save can’t be confirmed either way: says so until a check succeeds', async () => {
    await start();
    const review = await open();
    const unsure = 'Couldn’t confirm that Tuesday’s dinner was saved. Try again to check.';
    const offline = () => void (relay.online = false);
    relay.failures.push('lost-answer');
    relay.beforePublish = offline;
    let result: any = await go(review);
    expect(resultText(review, result)).toBe(unsure);
    let progress = progressAfter('none', result.status);
    // Still offline: "Nothing was changed" could be false.
    result = await go(review);
    expect(result.status).toBe('unconfirmed');
    expect(resultText(review, result, progress)).toBe(unsure);

    relay.online = true;
    const groceriesUnsure =
      'Tuesday’s dinner is changed, but your grocery update couldn’t be confirmed. Try again to check.';
    relay.failures.push('lost-answer');
    result = await go(review);
    expect(resultText(review, result, progress)).toBe(groceriesUnsure);
    progress = progressAfter(progress, result.status);
    result = await go(review);
    expect(resultText(review, result, progress)).toBe(groceriesUnsure);

    relay.online = true;
    relay.beforePublish = null;
    expect((await go(review)).status).toBe('saved');
    expect(relay.published).toHaveLength(2);
  });

  it('13: a check that only finds an older version doesn’t count as finding the old dinner', async () => {
    await start();
    const review = await open();
    relay.failures.push('refuse');
    relay.beforePublish = () => void (relay.events.get(PLAN)!.created_at = 999);
    expect((await go(review)).status).toBe('dinner-unconfirmed');

    relay.reset();
    plannerStore.clear();
    groceryStore.clear();
    await start();
    relay.failures.push('ok', 'refuse');
    relay.beforePublish = () => void (relay.events.get(LIST)!.created_at = 999);
    expect((await go(await open())).status).toBe('groceries-unconfirmed');
  });

  it('13: a third dinner found by the check isn’t reported as “nothing was changed”', async () => {
    await start();
    const review = await open();
    relay.failures.push('refuse');
    relay.beforePublish = () =>
      relay.edit(PLAN, (p) => (p.days.tue.slots.dinner = recipe('pie', 'Pie')));
    expect((await go(review)).status).toBe('dinner-unconfirmed');
    relay.beforePublish = null;
    expect((await go(review)).status).toBe('changed');
  });

  it('waits for an earlier planner edit to reach the list before reviewing', async () => {
    seed(PLAN, plan());
    seed(LIST, list());
    await plannerStore.ensureWeek(WEEK);
    plannerStore.setSlot(WEEK, 'thu', 'dinner', { type: 'text', text: 'Eating out' });
    const review = await open();
    expect(texts(review)).toContain('change Onions: 2 → 1');
    expect((await go(review)).status).toBe('saved');
    expect(savedList().items.some((i: any) => i.name === 'Carrots')).toBe(false);
  });

  it('loads the lists once when a page asks while a planner edit is loading them', async () => {
    seed(PLAN, plan());
    seed(LIST, list());
    await plannerStore.ensureWeek(WEEK);
    const { readOwnRecords } = await import('$lib/services/ownRecords');
    const reads = vi.mocked(readOwnRecords).mockClear();
    plannerStore.clearSlot(WEEK, 'thu', 'dinner');
    await Promise.all([groceryStore.load(), groceryStore.settleSync()]);
    expect(reads).toHaveBeenCalledTimes(1);
    await openList();
    expect(item('carrots')).toBeUndefined();
  });

  it('takes a meal off the list later when the lists couldn’t be loaded at the time', async () => {
    seed(PLAN, plan());
    seed(LIST, list());
    await plannerStore.ensureWeek(WEEK);
    relay.online = false;
    plannerStore.clearSlot(WEEK, 'thu', 'dinner');
    await groceryStore.settleSync();
    expect(get(groceryStore).loadFailed).toBe(true);
    relay.online = true;
    await groceryStore.load();
    const [shown] = get(groceryStore).lists;
    expect(shown.items.some((i) => i.name === 'Carrots')).toBe(false);
    expect(shown.items.some((i) => i.name === 'Coffee')).toBe(true);
  });

  const endState = async (
    run: (review: DinnerReview, on: Set<string>) => Promise<ApprovalResult[]>
  ) => {
    await start();
    const review = await open();
    const on = without(review, 'harissa');
    const results = await run(review, on);
    expect(results.map((r) => r.status)).toEqual(results.map(() => 'saved'));
    return [
      tue(),
      savedList()
        .items.map((i: any) => [
          i.name,
          i.quantity,
          i.checked,
          i.sources?.map((s: any) => s.occurrenceId)
        ])
        .sort(),
      relay.published.length,
      relay.events.size
    ];
  };

  it('a meal saved somewhere else while the signer asks is not wiped', async () => {
    await start();
    const review = await open();
    askSigner.mockImplementationOnce(async () => {
      relay.edit(PLAN, (p) => (p.days.thu.slots.dinner = recipe('pie', 'Pie')));
    });
    expect((await go(review)).status).toBe('dinner-not-saved');
    expect(relay.payload(PLAN).days.thu.slots.dinner.title).toBe('Pie');
    expect(relay.published).toEqual([]);
  });

  it('14: a double tap, a retry after an unseen success, and two tabs match one approval', async () => {
    const once = await endState(async (r, on) => [await go(r, on)]);
    expect(once[2]).toBe(2);

    const ways: Array<(r: DinnerReview, on: Set<string>) => Promise<ApprovalResult[]>> = [
      async (r, on) => [await go(r, on), await go(r, on)],
      (r, on) => Promise.all([go(r, on), go(r, on)]),
      // The dinner, then the groceries, saved without an answer.
      async (r, on) => {
        relay.failures.push('lost-answer');
        return [await go(r, on), await go(r, on)];
      },
      async (r, on) => {
        relay.failures.push('ok', 'lost-answer');
        return [await go(r, on), await go(r, on)];
      },
      // Another tab starts with its own stores, from the same review.
      async (r, on) => {
        const first = await go(r, on);
        plannerStore.clear();
        groceryStore.clear();
        return [first, await go(r, on)];
      }
    ];
    for (const way of ways) {
      relay.reset();
      plannerStore.clear();
      groceryStore.clear();
      expect(await endState(way)).toEqual(once);
    }
  });

  it('14: an unseen success that can’t be confirmed yet is found by Try again', async () => {
    await start();
    const review = await open();
    relay.failures.push('lost-answer');
    relay.beforePublish = () => void (relay.online = false);
    expect((await go(review)).status).toBe('dinner-unconfirmed');
    relay.beforePublish = null;
    relay.online = true;
    expect((await go(review)).status).toBe('saved');
    expect(relay.published).toHaveLength(2);
  });

  it('15: saves in the same second leave the later version current', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000 * 1000);
    await start();
    await go(await open());
    expect(relay.events.get(PLAN)!.created_at).toBe(1001);
    plannerStore.setWeekNotes(WEEK, 'later');
    await plannerStore.settle(WEEK);
    expect(relay.payload(PLAN).notes).toBe('later');
    expect(relay.events.get(PLAN)!.created_at).toBe(1002);
    groceryStore.toggleItem('list1', 'coffee');
    await groceryStore.settle('list1');
    expect(item('coffee').checked).toBe(true);
  });

  it('stops when another account signs in, before and during a save', async () => {
    await start();
    const review = await open();
    (userPublickey as any).set('c'.repeat(64));
    expect((await go(review)).status).toBe('account-changed');
    expect(relay.published).toHaveLength(0);

    (userPublickey as any).set(ME);
    let saves = 0;
    relay.beforePublish = () => {
      if (++saves === 1) (userPublickey as any).set('c'.repeat(64));
    };
    expect((await go(review)).status).toBe('account-changed');
    expect(relay.published).toHaveLength(1); // the dinner only
    // Nothing of the last account's is shown to this one.
    expect(get(plannerStore).weeks).toEqual({});
  });
});

describe('when groceries can’t change', () => {
  it('17: no list for the week: changes the dinner and makes no list', async () => {
    await start(plan(), null);
    const review = await open();
    expect(review).toMatchObject({ groceries: 'no-list', rows: [] });
    expect((await go(review)).status).toBe('saved');
    expect([...relay.events.keys()]).toEqual([PLAN]);
  });

  it('17: unreadable ingredients: groceries stay, through later edits too', async () => {
    next = { ...beef, lines: null };
    await start();
    const review = await open();
    expect(review).toMatchObject({ groceries: 'unreadable', rows: [] });
    await go(review);
    await laterEdits();
    expect(item('harissa')).toMatchObject({ quantity: '2 tbsp' });
    expect(item('onions')).toMatchObject({ quantity: '3' });
  });

  it('17: a text dinner only adds', async () => {
    const p = plan();
    p.days.tue.slots.dinner = { type: 'text', text: 'Pizza' };
    await start(p);
    const review = await open();
    expect(texts(review)).toEqual([
      'add Beef: 1 lb',
      'add Green Beans: 8 oz',
      'change Onion: 1 → 2'
    ]);
    expect((await go(review)).status).toBe('saved');
  });
});

describe('18: servings', () => {
  it('scales the groceries and labels what couldn’t be scaled', async () => {
    planned = 2;
    next = { ...beef, lines: ['1 onion', '1 lb beef', '2-3 cloves garlic'] };
    expect(parseIngredient('2-3 cloves garlic').name).toBeTruthy();
    await start();
    const review = await open();
    const said = texts(review);
    expect(said).toContain('add Beef: 1/2 lb');
    expect(said.find((t) => /garlic/i.test(t))).toMatch(/\(unscaled\)$/);
  });
});

describe('20: what is saved', () => {
  it('adds no field or tag that isn’t already written today', async () => {
    await start(plan(), { ...list(), recipeLinks: [address('cod'), address('soup')] });
    const review = await open();
    const keys = (value: any, path = '', out = new Set<string>()): Set<string> => {
      if (Array.isArray(value)) value.forEach((v) => keys(v, `${path}[]`, out));
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          out.add(`${path}.${k}`);
          keys(v, `${path}.${k}`, out);
        }
      }
      return out;
    };
    const before = [keys(relay.payload(PLAN)), keys(savedList())];
    await go(review, without(review, 'harissa'));
    for (const k of keys(relay.payload(PLAN))) expect(before[0], k).toContain(k);
    for (const k of keys(savedList())) expect(before[1], k).toContain(k);
    const tagNames = (e: StoredEvent) => e.tags.map((t) => t[0]).sort();
    expect(tagNames(relay.events.get(PLAN)!)).toEqual(['client', 'd']);
    expect(
      relay.events
        .get(LIST)!
        .tags.filter((t) => t[0] === 'a')
        .map((t) => t[1])
        .sort()
    ).toEqual([address('beef'), address('cod'), address('soup')]);
  });
});

describe('19: flag off', () => {
  it('the automatic sync is main’s: removes a checked item', async () => {
    dinnerChangesFlag.set(false);
    const l = list();
    l.items.find((i) => i.name === 'Cod').checked = true;
    await start(plan(), l);
    plannerStore.setSlot(WEEK, 'tue', 'dinner', { type: 'text', text: 'Out' });
    await groceryStore.settle('list1');
    expect(item('cod')).toBeUndefined();
  });

  it('flag on: the same edit leaves the checked item, and no change saves nothing', async () => {
    const l = list();
    l.items.find((i) => i.name === 'Cod').checked = true;
    await start(plan(), l);
    plannerStore.setSlot(WEEK, 'tue', 'dinner', { type: 'text', text: 'Out' });
    await groceryStore.settle('list1');
    expect(item('cod')).toMatchObject({ checked: true, quantity: '1 lb' });
    expect(item('harissa')).toBeUndefined();
    const count = relay.published.length;
    plannerStore.setDayNotes(WEEK, 'mon', 'hello');
    expect(groceryStore.hasUnsavedEdit('list1')).toBe(false);
    await plannerStore.settle(WEEK);
    expect(relay.published).toHaveLength(count + 1);
  });

  for (const flag of [true, false]) {
    it(`flag ${flag}: an edit made before the lists load reaches them`, async () => {
      dinnerChangesFlag.set(flag);
      seed(PLAN, plan());
      seed(LIST, list());
      await plannerStore.ensureWeek(WEEK);
      plannerStore.clearSlot(WEEK, 'thu', 'dinner');
      plannerStore.clearSlot(WEEK, 'tue', 'dinner');
      // A meal put back before the lists arrive keeps its groceries.
      plannerStore.setSlot(WEEK, 'tue', 'dinner', recipe('cod', 'Cod') as any);
      await groceryStore.settleSync();
      if (!flag) await groceryStore.load();
      await openList();
      expect(savedList().items.map((i: any) => `${i.name} ${i.quantity}`)).toEqual([
        'Cod 1 lb',
        'Harissa 2 tbsp',
        'Onions 2',
        'Coffee 1 bag'
      ]);
    });
  }
});
