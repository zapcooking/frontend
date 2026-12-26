import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COOK_PERK_KEYS,
  COOK_PLUS_PERKS,
  COOK_PLUS_TOOLS,
  MEMBER_PERKS,
  NAME_PERK,
  OWN_PROFILE,
  memberPerk,
  perkHref
} from './cookPlusCopy';
import { parseFreshView } from './freshFeed/topicRoute';
import { TIER_CONFIGS } from './membership/tiers';

describe('the shared perk list', () => {
  it('opens a page that exists, for every link', () => {
    for (const { href } of MEMBER_PERKS.flatMap((perk) => perk.links)) {
      const { pathname, searchParams } = new URL(href, 'https://zap.cooking');
      const route = href === OWN_PROFILE ? '/user/[slug]/[[tab]]' : pathname;
      expect(existsSync(`src/routes${route}/+page.svelte`), href).toBe(true);
      const view = searchParams.get('view');
      if (view) expect(parseFreshView(view), href).toBe(view);
    }
  });
  it('fills in the member’s own profile, and only that', () => {
    expect(perkHref(memberPerk('badge').links[0], 'npub1x')).toBe('/user/npub1x');
    expect(perkHref(memberPerk('souschef').links[0], 'npub1x')).toBe('/souschef');
  });
  it('is where the sales page and the welcome pages get their words', () => {
    const names = [NAME_PERK.name, ...MEMBER_PERKS.map((perk) => perk.name)];
    for (const perk of COOK_PLUS_PERKS) expect(names).toContain(perk.label);
    for (const tool of COOK_PLUS_TOOLS) expect(names).toContain(tool.name);
    for (const tier of Object.values(TIER_CONFIGS))
      for (const name of names) expect(tier.features).toContain(`✓ ${name}`);
    const pages = ['MembersPage.svelte', 'confirmation/+page.svelte'].map((file) =>
      readFileSync(`src/routes/membership/${file}`, 'utf8')
    );
    for (const page of pages) expect(page).toContain('MEMBER_PERKS');
  });
  it('covers every perk on the sales page, in one section or another', () => {
    const shown = [...COOK_PLUS_TOOLS, ...COOK_PLUS_PERKS].map((item) => item.key).concat('fresh');
    for (const perk of MEMBER_PERKS) expect(shown).toContain(perk.key);
  });
  it('promises nothing members don’t get', () => {
    const words = JSON.stringify([MEMBER_PERKS, COOK_PLUS_PERKS, TIER_CONFIGS]);
    expect(words).not.toMatch(
      /market|collection|early|roadmap|vote|gated|analytics|priority|lightning address/i
    );
  });
  it('has the large cards the page asks for', () => {
    expect(COOK_PERK_KEYS.map((key) => memberPerk(key).links[0].text)).toEqual([
      'Save a recipe',
      'Ask Cheffy',
      'Plan my week',
      'Check a recipe'
    ]);
  });
});
