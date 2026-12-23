/** Server code asks `import.meta.env.DEV`, which is decided when the site is built. */
import { expect, it } from 'vitest';

it('no server code asks the environment whether this is production', () => {
  const files = import.meta.glob(['/src/**/*.ts', '!/src/**/*.test.ts'], {
    query: '?raw',
    import: 'default',
    eager: true
  }) as Record<string, string>;
  expect(Object.keys(files).length).toBeGreaterThan(100);
  const found = Object.keys(files).filter((f) => /(?<!process\.)\benv\.NODE_ENV/.test(files[f]));
  expect(found).toEqual([]);
});
