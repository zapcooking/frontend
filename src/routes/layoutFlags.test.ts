/**
 * These flags reach the page as strings; the root layout turns each on only
 * for exactly 'true'. Missing or any other value: off. wrangler.jsonc keeps
 * automatic memory, Keepers, Dinner changes, Taste Test and the Nourish carb line
 * on in production and previews, and usual swaps on for previews only.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const env: Record<string, string | undefined> = {};
vi.mock('$env/dynamic/public', () => ({ env }));
const { load } = await import('./+layout.server');

async function served(value: string | undefined) {
  env.PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED = value;
  const data = (await (load as unknown as () => Promise<Record<string, string>>)()) ?? {};
  // The layout's rule: `data.cheffyAutoMemoryEnabled === 'true'`.
  return data.cheffyAutoMemoryEnabled === 'true';
}

describe('PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED', () => {
  it('on only for "true"', async () => {
    expect(await served('true')).toBe(true);
    for (const v of [undefined, '', 'false', 'TRUE', '1', 'yes', ' true']) {
      expect(await served(v), String(v)).toBe(false);
    }
  });

  it('is independent of the cooking preferences flag', async () => {
    env.PUBLIC_KITCHEN_PROFILE_ENABLED = 'true';
    env.PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED = undefined;
    const data = (await (load as unknown as () => Promise<Record<string, string>>)()) ?? {};
    expect(data.kitchenProfileEnabled).toBe('true');
    expect(data.cheffyAutoMemoryEnabled).toBe('false');
  });

  it('wrangler.jsonc: on in production and previews, with the cooking preferences flag it needs', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    for (const name of ['PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED', 'PUBLIC_KITCHEN_PROFILE_ENABLED']) {
      const found = [...src.matchAll(new RegExp(`"${name}":\\s*"(\\w+)"`, 'g'))];
      expect(
        found.map((m) => m[1]),
        name
      ).toEqual(['true', 'true']);
      expect(found[0].index, name).toBeLessThan(preview);
      expect(found[1].index, name).toBeGreaterThan(preview);
    }
  });
});

describe('PUBLIC_KEEPERS_ENABLED', () => {
  async function servedKeepers(value: string | undefined) {
    env.PUBLIC_KEEPERS_ENABLED = value;
    const data = (await (load as unknown as () => Promise<Record<string, string>>)()) ?? {};
    // The layout's rule: `data.keepersEnabled === 'true'`.
    return data.keepersEnabled === 'true';
  }

  it('on only for "true"', async () => {
    expect(await servedKeepers('true')).toBe(true);
    for (const v of [undefined, '', 'false', 'TRUE', '1', 'yes', ' true']) {
      expect(await servedKeepers(v), String(v)).toBe(false);
    }
  });

  it('wrangler.jsonc: on in production and previews, with the Sous Chef flag it needs', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    for (const name of ['PUBLIC_KEEPERS_ENABLED', 'PUBLIC_SOUS_CHEF_COOK_ENABLED']) {
      const found = [...src.matchAll(new RegExp(`"${name}":\\s*"(\\w+)"`, 'g'))];
      expect(
        found.map((m) => m[1]),
        name
      ).toEqual(['true', 'true']);
      expect(found[0].index, name).toBeLessThan(preview);
      expect(found[1].index, name).toBeGreaterThan(preview);
    }
  });
});

describe('PUBLIC_DINNER_CHANGES_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_DINNER_CHANGES_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.dinnerChangesEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: on in production and previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    const found = [...src.matchAll(/"PUBLIC_DINNER_CHANGES_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['true', 'true']);
    expect(found[0].index).toBeLessThan(preview);
    expect(found[1].index).toBeGreaterThan(preview);
  });
});

describe('PUBLIC_TASTE_TEST_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_TASTE_TEST_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.tasteTestEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: on in production and previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    const found = [...src.matchAll(/"PUBLIC_TASTE_TEST_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['true', 'true']);
    expect(found[0].index).toBeLessThan(preview);
    expect(found[1].index).toBeGreaterThan(preview);
  });

  it('wrangler.jsonc: previews use the same Cheffy model as production', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const models = [...src.matchAll(/^\s*"AI_CHEFFY_CHAT_MODEL":\s*"([^"]+)"/gm)].map((m) => m[1]);
    expect(models).toHaveLength(2);
    expect(models[0]).toBe(models[1]);
  });
});

describe('PUBLIC_NOURISH_CARB_LINE_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_NOURISH_CARB_LINE_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.nourishCarbLineEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: true in production and previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    const found = [...src.matchAll(/"PUBLIC_NOURISH_CARB_LINE_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['true', 'true']);
    expect(found[0].index).toBeLessThan(preview);
    expect(found[1].index).toBeGreaterThan(preview);
  });
});

describe('PUBLIC_USUAL_SWAPS_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_USUAL_SWAPS_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.usualSwapsEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: false in production, true for previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    const found = [...src.matchAll(/"PUBLIC_USUAL_SWAPS_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['false', 'true']);
    expect(found[0].index).toBeLessThan(preview);
    expect(found[1].index).toBeGreaterThan(preview);
  });
});

describe('PUBLIC_COOKING_SYNC_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_COOKING_SYNC_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.cookingSyncEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: off in production and previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const found = [...src.matchAll(/"PUBLIC_COOKING_SYNC_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['false', 'false']);
  });
});

describe('PUBLIC_ASK_CHEFFY_RECIPE_ENABLED', () => {
  it('on only for "true"', async () => {
    for (const v of ['true', undefined, '', 'false', 'TRUE', '1', ' true']) {
      env.PUBLIC_ASK_CHEFFY_RECIPE_ENABLED = v;
      const data = await (load as unknown as () => Promise<Record<string, string>>)();
      expect(data.askCheffyRecipeEnabled === 'true', String(v)).toBe(v === 'true');
    }
  });

  it('wrangler.jsonc: false in production, true for previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const preview = src.indexOf('"preview"');
    const found = [...src.matchAll(/"PUBLIC_ASK_CHEFFY_RECIPE_ENABLED":\s*"(\w+)"/g)];
    expect(found.map((m) => m[1])).toEqual(['false', 'true']);
    expect(found[0].index).toBeLessThan(preview);
    expect(found[1].index).toBeGreaterThan(preview);
  });
});
