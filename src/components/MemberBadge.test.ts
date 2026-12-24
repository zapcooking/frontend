// @vitest-environment jsdom

/** The badge after a member's name: who has one, its label, and its colors. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MembershipTier } from '$lib/stores/membershipStatus';

const h = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock('$lib/stores/membershipStatus', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await original()),
    membershipStatusMap: writable({}),
    queueMembershipLookup: (pubkey: string) => void h.asked.push(pubkey)
  };
});

import { tick } from 'svelte';
import { membershipStatusMap } from '$lib/stores/membershipStatus';
import MemberBadge from './MemberBadge.svelte';

const PK = 'ab'.repeat(32);
const setStatus = async (active: boolean, tier: MembershipTier) => {
  (membershipStatusMap as unknown as { set(v: unknown): void }).set({ [PK]: { active, tier } });
  await tick();
};
const svg = () => document.querySelector('svg');
let badge: MemberBadge;
beforeEach(() => {
  h.asked.length = 0;
  badge = new MemberBadge({ target: document.body, props: { pubkey: PK.toUpperCase(), size: 20 } });
});
afterEach(async () => {
  badge.$destroy();
  await setStatus(false, 'unknown');
  document.body.innerHTML = '';
});

it('looks the person up, and shows nothing unless they are a member now', async () => {
  expect(h.asked).toEqual([PK]);
  expect(svg()).toBeNull();
  await setStatus(false, 'cook_plus');
  expect(svg()).toBeNull();
});

for (const [tier, label, fill, mark] of [
  ['cook_plus', 'Cook+', '#EC4700', '#FFFFFF'],
  ['founders', 'Founders Club', '#F5B800', '#33201A'],
  ['pro_kitchen', 'Pro Kitchen', '#8B5CF6', '#FFFFFF'],
  ['lifetime', 'Lifetime', '#EC4700', '#FFFFFF']
] as [MembershipTier, string, string, string][])
  it(`${tier}: its label and colors`, async () => {
    await setStatus(true, tier);
    expect(svg()!.getAttribute('aria-label')).toBe(label);
    expect(svg()!.parentElement!.title).toBe(label);
    expect(svg()!.getAttribute('width')).toBe('20');
    expect(svg()!.querySelector('circle')!.getAttribute('fill')).toBe(fill);
    expect(svg()!.querySelector('g')!.getAttribute('stroke')).toBe(mark);
    expect(svg()!.querySelector(':scope > path')!.getAttribute('fill')).toBe(mark);
  });
