/**
 * The pantry, a grocery list and a week of the meal plan, for tests of what works the
 * same in all three. An item is a name; in the meal plan it's a dinner, each on its own
 * day. Stores are imported when opened, so that a test can have several copies.
 */
import { get } from 'svelte/store';

const WEEK = '2026-W29';
/** The day of each dinner. */
const DAYS: Record<string, string> = {
  ...{ Milk: 'mon', Tea: 'tue', Oil: 'wed', Rum: 'thu', Eggs: 'fri', Jam: 'sat' }
};

const pantryItem = (name: string) => ({
  ...{ id: name, name, normalizedName: name.toLowerCase(), createdAt: 1, updatedAt: 1 }
});
const listItem = (name: string) => ({
  ...{ id: name, name, quantity: '', category: 'other', checked: false, addedAt: 1 },
  origin: 'manual'
});
const names = (items: { name: string }[]) => items.map((i) => i.name).sort();
const mealNames = (days: Record<string, any> = {}) =>
  Object.values(days)
    .flatMap((day) => day.slots?.dinner?.text ?? [])
    .sort();

export const KINDS = {
  pantry: {
    dTag: 'pantry',
    body: (items: string[]) => ({ schemaVersion: 1, items: items.map(pantryItem) }),
    read: (body: any) => names(body.items),
    async open() {
      const { pantryStore: store } = await import('$lib/stores/pantryStore');
      return {
        store,
        load: () => store.load(),
        add: (name: string) => void store.addItems(name),
        takeOff: (name: string) =>
          void store.removeItem(get(store).pantry.items.find((i) => i.name === name)!.id),
        save: () => store.saveNow(),
        shown: () => names(get(store).pantry.items),
        why: () => get(store).notSaved ?? undefined,
        unsaved: () => get(store).unsaved,
        retry: async () => store.retrySave((await import('$lib/askAgain')).askAgain())
      };
    }
  },
  groceries: {
    dTag: 'grocery-shop',
    body: (items: string[]) => ({
      ...{ id: 'shop', title: 'shop', items: items.map(listItem), recipeLinks: [] }
    }),
    read: (body: any) => names(body.items),
    async open() {
      const { groceryStore: store } = await import('$lib/stores/groceryStore');
      return {
        store,
        load: () => store.load(),
        add: (name: string) => void store.addItem('shop', name, '', 'other'),
        takeOff(name: string) {
          const { items } = get(store).lists.find((l) => l.id === 'shop')!;
          store.removeItem('shop', items.find((i) => i.name === name)!.id);
        },
        save: () => store.saveNow(),
        shown: () => names(get(store).lists.find((l) => l.id === 'shop')?.items ?? []),
        why: () => get(store.notices).shop?.why,
        unsaved: () => store.hasUnsavedEdit('shop'),
        retry: async () => store.retrySave('shop', (await import('$lib/askAgain')).askAgain()),
        remove: () => store.deleteLists(['shop'])
      };
    }
  },
  'the meal plan': {
    dTag: `mealplan-${WEEK}`,
    body: (items: string[]) => ({
      ...{ schemaVersion: 1, week: WEEK },
      days: Object.fromEntries(
        items.map((text) => [DAYS[text], { slots: { dinner: { type: 'text', text } } }])
      )
    }),
    read: (body: any) => mealNames(body.days),
    async open() {
      const { plannerStore: store } = await import('$lib/stores/plannerStore');
      return {
        store,
        // Going to the week it's on doesn't load again.
        load: () => (get(store).initialized ? store.refresh() : store.goToWeek(WEEK)),
        add: (text: string) =>
          void store.setSlot(WEEK, DAYS[text] as 'mon', 'dinner', { type: 'text', text }),
        takeOff: (text: string) => void store.clearSlot(WEEK, DAYS[text] as 'mon', 'dinner'),
        save: () => store.saveNow(),
        shown: () => {
          const week = get(store).weeks[WEEK];
          return week?.status === 'ok' ? mealNames(week.plan.days) : [];
        },
        why: () => get(store.notices)[WEEK]?.why,
        unsaved: () => store.hasUnsavedEdit(WEEK),
        retry: () => store.retrySave(WEEK),
        remove: () => store.deleteWeek(WEEK)
      };
    }
  }
};
