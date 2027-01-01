import { describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nourish/nourishDiscovery', () => ({
  ensurePantryRelaySet: vi.fn(async () => 'pantry-set')
}));
import {
  COOK_CONTEXT_PREFIX,
  contextFromPlannedSlot,
  contextFromRecipePage,
  cookHref,
  parseCookingContext,
  readCookingContext,
  saveCookingContext,
  type CookingContext,
  type KeyValueStorage
} from './context';
import { loadRecipeForCooking, readNourishEvidence, type RecipeLoadDeps } from './load';
import {
  buildCookSession,
  ingredientPrep,
  adjustServings,
  scalingMessage,
  servingsView,
  stepAfter,
  stepReviewMessage,
  type CookSession
} from './session';
import { stepTimes } from './prep';
import {
  adaptationDayNote,
  approvedAdaptationFromDayNotes,
  matchAdaptationNote
} from '$lib/mealplan/ketoDraft/adaptations';
import type { MealPlanDay } from '$lib/mealplan/schema';
import {
  FIXTURE_A,
  FIXTURE_D,
  FIXTURE_PUBKEY,
  FIXTURE_TITLE,
  fixturePlan,
  fixtureRecipeContent,
  fixtureRecipeEvent
} from './fixtures';

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

const recipeDeps = (
  event: ReturnType<typeof fixtureRecipeEvent> | null
): RecipeLoadDeps & { calls: unknown[] } => {
  const calls: unknown[] = [];
  return { calls, fetchRecipe: async (f) => (calls.push(f), event) };
};

async function openInSousChef(
  ctx: CookingContext,
  event = fixtureRecipeEvent()
): Promise<CookSession> {
  // Same path as the page: save → read back by id → load the original → build.
  const storage = memoryStorage();
  expect(saveCookingContext(storage, 'abc123def456', ctx)).toBe(true);
  const read = readCookingContext(storage, 'abc123def456');
  expect(read).toEqual(ctx);
  const loaded = await loadRecipeForCooking(read!.recipe, recipeDeps(event));
  if (loaded.status !== 'ok') throw new Error(loaded.status);
  const built = buildCookSession(loaded.recipe, read!);
  if (built.status !== 'ok') throw new Error(built.status);
  return built.session;
}

describe('recipe opened directly', () => {
  it('reaches Sous Chef with the real recipe id, its own yield and no swaps', async () => {
    const ctx = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4'
    });
    expect(ctx).toEqual({
      v: 1,
      recipe: FIXTURE_A,
      servings: 4,
      servingsSource: 'recipe-yield',
      swaps: [],
      swapNote: 'none',
      origin: { kind: 'recipe' }
    });
    expect(cookHref(ctx!, 'abc123def456')).toBe(
      `/souschef/cook?recipe=${encodeURIComponent(FIXTURE_A)}&s=abc123def456`
    );
    const s = await openInSousChef(ctx!);
    expect(s.title).toBe(FIXTURE_TITLE);
    expect(s.scaling).toBe('as-written');
    expect(s.ingredients.map((i) => i.display)).toEqual(s.ingredients.map((i) => i.original));
    expect(s.swaps).toEqual([]);
    expect(s.stepsToReview).toEqual([]);
    expect(s.steps.map((st) => st.text)).toEqual(
      fixtureRecipeContent()
        .split('\n')
        .filter((l) => /^\d+\. /.test(l))
        .map((l) => l.replace(/^\d+\. /, ''))
    );
  });

  it('carries the scale picked on the recipe page as selected servings', () => {
    const ctx = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4',
      scale: 2
    });
    expect(ctx).toMatchObject({ servings: 8, servingsSource: 'session' });
  });

  it('keeps amounts as written when the yield is unknown or a range', () => {
    for (const recipeServings of ['', 'a crowd', '4-6']) {
      const ctx = contextFromRecipePage({
        kind: 30023,
        pubkey: FIXTURE_PUBKEY,
        identifier: FIXTURE_D,
        recipeServings,
        scale: 2
      });
      expect(ctx?.servingsSource).toBe('recipe-yield');
    }
  });

  it('does not open gated or non-recipe kinds', () => {
    expect(
      contextFromRecipePage({
        kind: 35000,
        pubkey: FIXTURE_PUBKEY,
        identifier: FIXTURE_D,
        recipeServings: '4'
      })
    ).toBeNull();
    expect(
      contextFromRecipePage({
        kind: 30023,
        pubkey: FIXTURE_PUBKEY,
        identifier: '',
        recipeServings: '4'
      })
    ).toBeNull();
  });
});

describe('planned dinner with a serving change and an approved swap', () => {
  function plannedContext(plannedServings: number | null = 6) {
    const plan = fixturePlan();
    return {
      plan,
      ctx: contextFromPlannedSlot({
        week: plan.week,
        day: 'wed',
        slot: 'dinner',
        planDay: plan.days.wed,
        plannedServings
      })
    };
  }

  it('builds the context from the slot, the planned servings and the approved swaps', () => {
    const { ctx } = plannedContext();
    expect(ctx).toEqual({
      v: 1,
      recipe: FIXTURE_A,
      servings: 6,
      servingsSource: 'household',
      swaps: [
        { from: 'rice', to: 'cauliflower rice' },
        { from: 'sugar', to: null }
      ],
      swapNote: 'matched',
      origin: { kind: 'plan', week: '2026-W51', day: 'wed', slot: 'dinner' }
    });
  });

  it('reaches Sous Chef scaled, with the swap beside the original and steps to review', async () => {
    const { ctx } = plannedContext();
    const s = await openInSousChef(ctx!);
    expect(s.scaling).toBe('scaled');
    expect(s.factor).toBe(1.5);
    expect(s.servings).toBe(6);

    const byOriginal = new Map(s.ingredients.map((i) => [i.original, i]));
    expect(byOriginal.get('2 lb chicken thighs, cubed')).toMatchObject({
      display: '3 lb chicken thighs, cubed',
      amount: 'scaled'
    });
    // Swap applied after scaling; the original line stays visible beside it.
    expect(byOriginal.get('1 cup jasmine rice')).toMatchObject({
      display: '1 ½ cup cauliflower rice',
      amount: 'scaled',
      swap: { from: 'rice', to: 'cauliflower rice' },
      leftOut: false
    });
    expect(byOriginal.get('1 tbsp brown sugar')).toMatchObject({
      leftOut: true,
      swap: { from: 'sugar', to: null }
    });

    // Steps keep their text and order; only the ones using a swapped ingredient need review.
    expect(s.steps[2].text).toBe(
      'Rinse the rice, then simmer it in a saucepan with 2 cups water for 15-18 minutes.'
    );
    expect(s.steps[2].times).toEqual(['15-18 minutes']);
    expect(s.stepsToReview).toEqual([2, 3, 5]);
    expect(s.steps[1].swaps).toEqual([{ from: 'sugar', to: null }]);
    expect(stepReviewMessage(s.steps[2].swaps)).toContain('written for the rice');
    expect(s.steps[3].swaps).toEqual([]);
  });

  it('labels a quantity that stays as written (a range) while the rest scale', async () => {
    const { ctx } = plannedContext();
    const s = await openInSousChef(ctx!);
    const garlic = s.ingredients.find((i) => i.original.startsWith('2-3 cloves'));
    expect(garlic).toMatchObject({ display: '2-3 cloves garlic, minced', amount: 'as-written' });
    expect(s.ingredients.find((i) => i.original === 'salt to taste')?.amount).toBe('no-amount');
    expect(scalingMessage(s, 6)).toBe(
      'The recipe serves 4. Amounts are scaled to 6 servings. 1 amount stays as written because it couldn’t be scaled reliably. Directions and times are as written.'
    );
  });

  it('keeps every amount as written, and says so, when the recipe yield is unknown', async () => {
    const { ctx } = plannedContext();
    const s = await openInSousChef(ctx!, fixtureRecipeEvent(''));
    expect(s.scaling).toBe('unknown-yield');
    expect(s.ingredients.every((i) => i.amount !== 'scaled')).toBe(true);
    expect(scalingMessage(s, 6)).toBe(
      'The recipe doesn’t say how many it serves, so amounts can’t be scaled to 6 and stay as written.'
    );
  });

  it('reads the plan without changing it', () => {
    const { plan } = plannedContext();
    const before = JSON.stringify(plan);
    contextFromPlannedSlot({
      week: plan.week,
      day: 'wed',
      slot: 'dinner',
      planDay: plan.days.wed,
      plannedServings: 6
    });
    expect(JSON.stringify(plan)).toBe(before);
  });

  it('carries no swaps that were not approved for this recipe', () => {
    const plan = fixturePlan();
    plan.days.wed!.notes =
      'Keto adaptation for Another Dish: swap the rice for cauliflower rice. Carbs not estimated for this version.';
    const ctx = contextFromPlannedSlot({
      week: plan.week,
      day: 'wed',
      slot: 'dinner',
      planDay: plan.days.wed
    });
    expect(ctx?.swaps).toEqual([]);
    expect(ctx?.servingsSource).toBe('recipe-yield');
    expect(ctx?.swapNote).toBe('none');
    expect(
      approvedAdaptationFromDayNotes(
        'Keto adaptation for X: swap the rice for pizza. Carbs not estimated for this version.',
        'X'
      )
    ).toBeNull();
  });

  it('opens nothing for a text entry or an empty slot', () => {
    const base = { week: '2026-W51', day: 'wed' as const, slot: 'dinner' as const };
    expect(
      contextFromPlannedSlot({
        ...base,
        planDay: { slots: { dinner: { type: 'text', text: 'Leftovers' } } }
      })
    ).toBeNull();
    expect(contextFromPlannedSlot({ ...base, planDay: undefined })).toBeNull();
  });
});

describe('stored context', () => {
  it('only writes its own session key', () => {
    const storage = memoryStorage();
    const ctx = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4'
    })!;
    saveCookingContext(storage, 'abc123def456', ctx);
    expect([...storage.data.keys()]).toEqual([`${COOK_CONTEXT_PREFIX}abc123def456`]);
  });

  it('rejects tampered values', () => {
    const ok = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4'
    })!;
    expect(parseCookingContext({ ...ok, swaps: [{ from: 'beef', to: 'tofu' }] })).toBeNull();
    expect(parseCookingContext({ ...ok, servings: -2 })).toBeNull();
    expect(parseCookingContext({ ...ok, recipe: `35000:${FIXTURE_PUBKEY}:x` })).toBeNull();
    expect(readCookingContext(memoryStorage(), '../etc')).toBeNull();
  });
});

describe('missing recipe', () => {
  it('reports not-found when relays return nothing, without building a session', async () => {
    const deps = recipeDeps(null);
    expect(await loadRecipeForCooking(FIXTURE_A, deps)).toEqual({ status: 'not-found' });
    expect(deps.calls).toEqual([{ kinds: [30023], authors: [FIXTURE_PUBKEY], '#d': [FIXTURE_D] }]);
  });

  it('reports not-found when the fetch fails or returns another author', async () => {
    expect(
      await loadRecipeForCooking(FIXTURE_A, {
        fetchRecipe: async () => Promise.reject(new Error('down'))
      })
    ).toEqual({ status: 'not-found' });
    expect(
      await loadRecipeForCooking(
        FIXTURE_A,
        recipeDeps({ ...fixtureRecipeEvent(), pubkey: 'b'.repeat(64) })
      )
    ).toEqual({ status: 'not-found' });
  });

  it('rejects an invalid id and an article', async () => {
    expect(await loadRecipeForCooking(null, recipeDeps(null))).toEqual({ status: 'invalid' });
    expect(await loadRecipeForCooking('not-a-coordinate', recipeDeps(null))).toEqual({
      status: 'invalid'
    });
    const article = {
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      content: 'Just some thoughts.',
      tags: [['d', FIXTURE_D]]
    };
    expect(await loadRecipeForCooking(FIXTURE_A, recipeDeps(article))).toEqual({
      status: 'not-a-recipe'
    });
  });

  it('has nothing to cook when the recipe has no directions', () => {
    const r = buildCookSession(
      { title: 'Notes', content: '## Ingredients\n\n- 1 egg\n' },
      { servings: null, swaps: [] }
    );
    expect(r).toEqual({ status: 'no-directions', title: 'Notes' });
  });
});

describe('step navigation', () => {
  it('moves forward and back within the recipe steps', () => {
    expect(stepAfter(0, 1, 5)).toBe(1);
    expect(stepAfter(1, -1, 5)).toBe(0);
    expect(stepAfter(0, -1, 5)).toBe(0);
    expect(stepAfter(4, 1, 5)).toBe(4);
    expect(stepAfter(9, 0, 5)).toBe(4);
    expect(stepAfter(0, 1, 0)).toBe(0);
  });
});

describe('prep view', () => {
  it('finds equipment, ingredient prep and lead-time steps from the recipe text', async () => {
    const ctx = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4'
    })!;
    const s = await openInSousChef(ctx);
    expect(s.equipment.map((e) => `${e.name}@${e.step}`)).toEqual([
      'Oven@1',
      'Baking sheet@1',
      'Parchment paper@1',
      'Saucepan@3',
      'Bowls@5'
    ]);
    expect(ingredientPrep(s).map((p) => p.prep.join(','))).toEqual(['cubed', 'minced', 'diced']);
    expect(s.leadTime.map((l) => `${l.step}:${l.reason}`)).toEqual(['1:Preheat', '2:Marinate']);
    expect(stepTimes('Rest overnight, then bake 1 hour or 45 mins.')).toEqual([
      'overnight',
      '1 hour',
      '45 mins'
    ]);
  });
});

describe('nourish evidence', () => {
  const recipe = { pubkey: FIXTURE_PUBKEY, identifier: FIXTURE_D, content: 'c' };
  const macros = {
    perServing: { kcal: 500, protein_g: 40, carbs_g: 45, fat_g: 12 },
    servingsUsed: 4,
    servingsParsed: true,
    confidence: 'estimate' as const,
    method: 'llm-per100g-v1' as const
  };

  it('uses this device first, then the published analysis, and never writes', async () => {
    let published = 0;
    const deps = {
      readDevice: () => null,
      fetchPublished: async () => (published++, { macros, contentHash: 'h' }),
      hash: async () => 'h'
    };
    expect(await readNourishEvidence(recipe, deps)).toEqual({
      scores: null,
      macros,
      source: 'nourish',
      current: true
    });
    expect(published).toBe(1);
    const device = await readNourishEvidence(recipe, {
      ...deps,
      readDevice: () => ({ macros, contentHash: 'old' })
    });
    expect(device).toMatchObject({ source: 'device', current: false });
    expect(published).toBe(1);
  });

  it('returns null when there is no analysis', async () => {
    expect(
      await readNourishEvidence(recipe, {
        readDevice: () => null,
        fetchPublished: async () => null,
        hash: async () => 'h'
      })
    ).toBeNull();
  });
});

describe('swap note matching (carry a swap only when reliably this recipe’s)', () => {
  const rice = { swaps: [{ from: 'rice', to: 'cauliflower rice' }] };
  const sugar = { swaps: [{ from: 'sugar', to: null }] };
  const open = (planDay: MealPlanDay) =>
    contextFromPlannedSlot({ week: '2026-W51', day: 'wed', slot: 'dinner', planDay });
  const dinner = { type: 'recipe' as const, a: FIXTURE_A, title: FIXTURE_TITLE };

  it('matches one line for the slot’s stored title', () => {
    const ctx = open({ slots: { dinner }, notes: adaptationDayNote(FIXTURE_TITLE, rice) });
    expect(ctx).toMatchObject({ swapNote: 'matched', swaps: rice.swaps });
  });

  it('ignores a repeated identical line', () => {
    const line = adaptationDayNote(FIXTURE_TITLE, rice);
    expect(open({ slots: { dinner }, notes: `${line}\n${line}` })).toMatchObject({
      swapNote: 'matched'
    });
  });

  it('carries nothing when two different lines name the recipe', () => {
    const notes = `${adaptationDayNote(FIXTURE_TITLE, rice)}\n${adaptationDayNote(FIXTURE_TITLE, sugar)}`;
    expect(open({ slots: { dinner }, notes })).toMatchObject({ swapNote: 'unreliable', swaps: [] });
  });

  it('carries nothing when another recipe that day has the same title', () => {
    const lunch = {
      type: 'recipe' as const,
      a: `30023:${'b'.repeat(64)}:other`,
      title: FIXTURE_TITLE
    };
    const ctx = open({ slots: { dinner, lunch }, notes: adaptationDayNote(FIXTURE_TITLE, rice) });
    expect(ctx).toMatchObject({ swapNote: 'unreliable', swaps: [] });
  });

  it('still carries when the same recipe is in another slot', () => {
    const lunch = { ...dinner };
    expect(
      open({ slots: { dinner, lunch }, notes: adaptationDayNote(FIXTURE_TITLE, rice) })
    ).toMatchObject({
      swapNote: 'matched'
    });
  });

  it('carries nothing when the slot has no stored title', () => {
    const ctx = open({
      slots: { dinner: { type: 'recipe', a: FIXTURE_A } },
      notes: adaptationDayNote(FIXTURE_TITLE, rice)
    });
    expect(ctx).toMatchObject({ swapNote: 'none', swaps: [] });
  });

  it('treats a line for this title with a swap outside the table as unreliable', () => {
    const notes = `Keto adaptation for ${FIXTURE_TITLE}: swap the rice for pizza. Carbs not estimated for this version.`;
    expect(matchAdaptationNote(notes, FIXTURE_TITLE)).toEqual({ status: 'unreliable' });
    expect(open({ slots: { dinner }, notes })).toMatchObject({ swapNote: 'unreliable', swaps: [] });
  });

  it('drops every swap when one does not match the loaded recipe’s ingredients', async () => {
    const ctx = open({
      slots: { dinner },
      notes: adaptationDayNote(FIXTURE_TITLE, {
        swaps: [...rice.swaps, { from: 'pasta', to: 'zucchini noodles' }]
      })
    })!;
    expect(ctx.swaps).toHaveLength(2);
    const s = await openInSousChef(ctx);
    expect(s.swapsDropped).toBe(true);
    expect(s.swaps).toEqual([]);
    expect(s.stepsToReview).toEqual([]);
    expect(s.ingredients.every((i) => i.swap === null && i.display === i.original)).toBe(true);
  });

  it('rejects a stored context that carries swaps without a matched note', () => {
    const ctx = open({ slots: { dinner }, notes: adaptationDayNote(FIXTURE_TITLE, rice) })!;
    expect(parseCookingContext({ ...ctx, swapNote: 'unreliable' })).toBeNull();
    expect(parseCookingContext(ctx)).toEqual(ctx);
  });
});

describe('servings for the session', () => {
  it('labels the source: recipe yield, household preference, selected for this session', () => {
    expect(
      servingsView(
        { servings: 4, servingsSource: 'recipe-yield' },
        { servings: 4, changed: false },
        '4'
      ).label
    ).toBe('4 servings · recipe yield');
    expect(
      servingsView(
        { servings: 6, servingsSource: 'household' },
        { servings: 6, changed: false },
        '4'
      ).label
    ).toBe('6 servings · household preference');
    expect(
      servingsView(
        { servings: 6, servingsSource: 'household' },
        { servings: 7, changed: true },
        '4'
      ).label
    ).toBe('7 servings · selected for this session');
    expect(
      servingsView({ servings: 8, servingsSource: 'session' }, { servings: 8, changed: false }, '4')
        .label
    ).toBe('8 servings · selected for this session');
  });

  it('shows the yield as written when it is a range or missing', () => {
    expect(
      servingsView(
        { servings: null, servingsSource: 'recipe-yield' },
        { servings: null, changed: false },
        '4-6'
      )
    ).toEqual({
      count: null,
      source: 'recipe-yield',
      label: 'Serves 4-6 · recipe yield'
    });
    expect(
      servingsView(
        { servings: null, servingsSource: 'recipe-yield' },
        { servings: null, changed: false },
        null
      ).label
    ).toBe('Servings not stated · recipe yield');
  });

  it('adjusts up and down from any starting point, within 1–100', () => {
    expect(adjustServings(4, 1, '4')).toBe(5);
    expect(adjustServings(1, -1, '4')).toBe(1);
    expect(adjustServings(100, 1, '4')).toBe(100);
    expect(adjustServings(null, 1, '4-6')).toBe(5);
    expect(adjustServings(null, 1, null)).toBe(1);
    expect(adjustServings(null, -1, null)).toBeNull();
  });

  it('scales to servings changed during the session', async () => {
    const ctx = contextFromRecipePage({
      kind: 30023,
      pubkey: FIXTURE_PUBKEY,
      identifier: FIXTURE_D,
      recipeServings: '4'
    })!;
    const loaded = await loadRecipeForCooking(ctx.recipe, recipeDeps(fixtureRecipeEvent()));
    if (loaded.status !== 'ok') throw new Error(loaded.status);
    const built = buildCookSession(loaded.recipe, { ...ctx, servings: adjustServings(4, 4, '4') });
    if (built.status !== 'ok') throw new Error(built.status);
    expect(built.session.factor).toBe(2);
    expect(built.session.ingredients[0].display).toBe('4 lb chicken thighs, cubed');
  });

  it('preserves the loaded event reference so callers can inspect its relays at tap time (Sous correction #6)', async () => {
    const evt = {
      ...fixtureRecipeEvent(),
      id: '1'.repeat(64),
      onRelays: [{ url: 'wss://pantry.zap.cooking' }]
    };
    const loaded = await loadRecipeForCooking(FIXTURE_A, recipeDeps(evt));
    if (loaded.status !== 'ok') throw new Error(loaded.status);
    expect(loaded.recipe.event).toBe(evt);
    expect(loaded.recipe.event?.onRelays).toEqual([{ url: 'wss://pantry.zap.cooking' }]);
    // Relay updates on the event after load remain visible through loaded.recipe.event.
    evt.onRelays.push({ url: 'wss://relay.damus.io' });
    expect(loaded.recipe.event?.onRelays).toHaveLength(2);
  });
});
