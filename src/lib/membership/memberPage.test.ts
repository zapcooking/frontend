import { describe, expect, it } from 'vitest';
import { memberPlan, membershipView, nameCanGoOnProfile } from './memberPage';

const pubkey = 'a'.repeat(64);
const view = (over: Partial<Parameters<typeof membershipView>[0]> = {}) =>
  membershipView({ pubkey, status: undefined, retrying: false, waitedOut: false, ...over });

describe('membershipView', () => {
  const active = { active: true, tier: 'cook_plus', state: 'active' } as const;
  const inactive = { active: false, tier: 'unknown', state: 'inactive' } as const;
  const unknown = { active: false, tier: 'unknown', state: 'unknown' } as const;

  it('sells to people who are signed out or not members', () => {
    expect(view({ pubkey: '' })).toBe('sales');
    expect(view({ pubkey: 'not-a-key' })).toBe('sales');
    expect(view({ status: inactive })).toBe('sales');
    expect(view({ status: inactive, waitedOut: true })).toBe('sales');
  });
  it('shows a member their page, however long the answer took', () => {
    expect(view({ status: active })).toBe('member');
    expect(view({ status: active, waitedOut: true, retrying: true })).toBe('member');
  });
  it('never sells to someone it has no answer for', () => {
    expect(view()).toBe('checking');
    expect(view({ waitedOut: true })).toBe('unknown');
    expect(view({ status: unknown })).toBe('unknown');
    expect(view({ status: { active: false, tier: 'unknown', unresolved: true } })).toBe('unknown');
    expect(view({ status: unknown, retrying: true })).toBe('checking');
    expect(view({ status: unknown, retrying: true, waitedOut: true })).toBe('unknown');
  });
});

describe('memberPlan', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const plan = (tier: string, expiresAt?: string) => memberPlan({ tier, expiresAt }, now, 'en-US');

  it('names the plan and says when it ends', () => {
    expect(plan('cook_plus', '2027-01-23T12:00:00Z')).toEqual({
      name: 'Cook+',
      heading: 'Welcome to your Cook+ kitchen',
      length: 'Active until Jan 23, 2027',
      lifetime: false
    });
    expect(plan('pro_kitchen', '2027-01-23T12:00:00Z').heading).toBe('Welcome to your Pro Kitchen');
  });
  it('calls any other active member Cook+', () => {
    expect(plan('member').name).toBe('Cook+');
    expect(plan('standard').name).toBe('Cook+');
  });
  it('gives founders and lifetime members no date', () => {
    expect(plan('founders', '2027-01-23T12:00:00Z')).toMatchObject({
      name: 'Founders Club',
      heading: 'Welcome to your Founders Club kitchen',
      length: 'Lifetime',
      lifetime: true
    });
    expect(plan('lifetime')).toMatchObject({
      name: null,
      heading: 'Welcome to your kitchen',
      length: 'Lifetime'
    });
    expect(plan('cook_plus', '2126-01-01T00:00:00Z')).toMatchObject({
      name: 'Cook+',
      length: 'Lifetime',
      lifetime: true
    });
  });
  it('leaves out a date it does not have', () => {
    expect(plan('cook_plus').length).toBe('Active');
    expect(plan('cook_plus', 'soon').length).toBe('Active');
  });
});

it('offers to put the name on a profile that has none, or an older zap.cooking one', () => {
  const shows = (nip05?: string) =>
    nameCanGoOnProfile({ status: 'found', profile: { pubkey, nip05 } as never }, 'ana@zap.cooking');
  expect([shows(), shows(''), shows('4dfc41a1@zap.cooking')]).toEqual([true, true, true]);
  expect([shows('Ana@zap.cooking'), shows('ana@example.com')]).toEqual([false, false]);
  const states = ['missing', 'loading', 'unconfirmed'] as const;
  expect(states.map((status) => nameCanGoOnProfile({ status }, 'ana@zap.cooking'))).toEqual([
    true,
    false,
    false
  ]);
});
