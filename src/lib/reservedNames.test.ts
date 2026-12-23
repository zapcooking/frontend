import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isReservedName } from './reservedNames';

/** What /api/nip05/claim accepts. Pages like `my-kitchen` can't be claimed anyway. */
const CLAIMABLE = /^[a-z0-9_]{3,20}$/;

/** First path parts that SvelteKit routes answer. A `(group)` adds nothing to the path. */
function routeNames(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => (/^\(.+\)$/.test(name) ? routeNames(`${dir}/${name}`) : [name]));
}

describe('reserved names', () => {
  it('covers every page and file at the top of the site', () => {
    const names = [...routeNames('src/routes'), ...readdirSync('static')];
    expect(names).toContain('explore');
    const missing = names.filter((name) => CLAIMABLE.test(name) && !isReservedName(name));
    expect(missing, 'add these to SITE_NAMES, and to Pantry').toEqual([]);
  });

  it('keeps every name that web or Pantry reserved before', () => {
    const before =
      'admin api www mail ftp localhost root support help about contact info team zapcooking zap ' +
      'cooking recipes recipe moderator mod staff official bot system live watch administrator ' +
      'security abuse postmaster webmaster email noreply';
    expect(before.split(' ').filter((name) => !isReservedName(name))).toEqual([]);
  });

  it('ignores case and spaces, and leaves other names free', () => {
    expect(isReservedName(' Explore ')).toBe(true);
    for (const name of ['alice', 'explorer', 'set']) expect(isReservedName(name)).toBe(false);
  });
});
