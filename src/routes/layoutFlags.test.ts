/**
 * PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED reaches the page as a string; the root
 * layout turns it on only for exactly 'true'. Missing or any other value: off.
 * wrangler.jsonc keeps it false in production and true for previews.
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

  it('wrangler.jsonc: false in production, true for previews', () => {
    const src = readFileSync('wrangler.jsonc', 'utf8');
    const values = [...src.matchAll(/"PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED":\s*"(\w+)"/g)].map(
      (m) => m[1]
    );
    expect(values).toEqual(['false', 'true']);
    expect(src.indexOf('"PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED": "true"')).toBeGreaterThan(
      src.indexOf('"preview"')
    );
  });
});
