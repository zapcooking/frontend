// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_PUBKEY = 'a'.repeat(64);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));

const { mockUserPublickey, mockMembershipStatusMap, mockQueueMembershipLookup } = vi.hoisted(() => {
  type Subscriber<T> = (value: T) => void;
  function makeWritable<T>(initial: T) {
    let value = initial;
    const subs = new Set<Subscriber<T>>();
    return {
      subscribe(fn: Subscriber<T>) {
        subs.add(fn);
        fn(value);
        return () => subs.delete(fn);
      },
      set(next: T) {
        value = next;
        for (const fn of subs) fn(value);
      }
    };
  }

  return {
    mockUserPublickey: makeWritable(''),
    mockMembershipStatusMap: makeWritable<Record<string, { active: boolean; tier: string }>>({}),
    mockQueueMembershipLookup: vi.fn()
  };
});

vi.mock('$lib/nostr', () => ({
  ndk: { subscribe: (fn: (v: unknown) => void) => { fn({}); return () => {}; } },
  userPublickey: mockUserPublickey
}));

vi.mock('$lib/stores/membershipStatus', () => ({
  membershipStatusMap: mockMembershipStatusMap,
  queueMembershipLookup: mockQueueMembershipLookup
}));

vi.mock('$lib/nourish/nourishAuth', () => ({
  nourishRequestHeaders: vi.fn(async () => ({}))
}));

vi.mock('$lib/nourish/ingredientStore', () => ({
  ingredientStore: { saveIngredients: vi.fn(async () => {}) }
}));

vi.mock('$lib/nourish/nourishRelay', () => ({
  computeContentHash: vi.fn(async () => 'test-hash')
}));

import NourishPage from './+page.svelte';

let page: { $destroy(): void } | null = null;

beforeEach(() => {
  mockUserPublickey.set('');
  mockMembershipStatusMap.set({});
  mockQueueMembershipLookup.mockClear();
  document.body.innerHTML = '';
});

afterEach(() => {
  page?.$destroy();
  page = null;
  document.body.innerHTML = '';
});

function mountPage() {
  page = new NourishPage({ target: document.body });
  return page;
}

describe('/nourish Cook+ prompt visibility', () => {
  it('shows exactly one Cook+ box and keeps the disclaimer when signed out', () => {
    mountPage();

    const lockCards = document.querySelectorAll('.lock-card');
    expect(lockCards).toHaveLength(1);
    expect(document.querySelectorAll('.member-banner')).toHaveLength(0);

    const membershipLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href="/membership"]'));
    expect(membershipLinks).toHaveLength(1);
    expect(membershipLinks[0].textContent?.trim()).toBe('Unlock Cook+');

    expect(document.querySelector('.analyze-btn')).toBeNull();
    expect(document.querySelector('.page-footer')?.textContent?.trim()).toBe(
      'Profiles are estimates based on ingredients. Not medical advice.'
    );
  });

  it('shows exactly one Cook+ box and keeps the disclaimer for a signed-in non-member', () => {
    mockUserPublickey.set(TEST_PUBKEY);
    mockMembershipStatusMap.set({
      [TEST_PUBKEY]: { active: false, tier: 'none' }
    });

    mountPage();

    expect(mockQueueMembershipLookup).toHaveBeenCalledWith(TEST_PUBKEY);
    expect(document.querySelectorAll('.lock-card')).toHaveLength(1);
    expect(document.querySelectorAll('.member-banner')).toHaveLength(0);

    const membershipLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href="/membership"]'));
    expect(membershipLinks).toHaveLength(1);
    expect(membershipLinks[0].textContent?.trim()).toBe('Unlock Cook+');

    expect(document.querySelector('.analyze-btn')).toBeNull();
    expect(document.querySelector('.page-footer')?.textContent?.trim()).toBe(
      'Profiles are estimates based on ingredients. Not medical advice.'
    );
  });

  it('leaves active Cook+ members unchanged with input tabs, CTA, no Cook+ box, and the disclaimer', () => {
    mockUserPublickey.set(TEST_PUBKEY);
    mockMembershipStatusMap.set({
      [TEST_PUBKEY]: { active: true, tier: 'cook_plus' }
    });

    mountPage();

    expect(document.querySelectorAll('.lock-card')).toHaveLength(0);
    expect(document.querySelectorAll('.member-banner')).toHaveLength(0);
    expect(document.querySelectorAll('a[href="/membership"]')).toHaveLength(0);

    const analyzeBtn = document.querySelector('.analyze-btn');
    expect(analyzeBtn).not.toBeNull();
    expect(analyzeBtn?.textContent).toContain("See what's inside");
    expect(document.querySelector('[role="tablist"]')).not.toBeNull();

    expect(document.querySelector('.page-footer')?.textContent?.trim()).toBe(
      'Profiles are estimates based on ingredients. Not medical advice.'
    );
  });

  it('transitions cleanly from one Cook+ box to member inputs when membership resolves', async () => {
    mockUserPublickey.set(TEST_PUBKEY);
    mountPage();

    expect(document.querySelectorAll('.lock-card')).toHaveLength(1);
    expect(document.querySelectorAll('.member-banner')).toHaveLength(0);

    mockMembershipStatusMap.set({
      [TEST_PUBKEY]: { active: true, tier: 'cook_plus' }
    });

    await vi.waitFor(() => expect(document.querySelector('.analyze-btn')).not.toBeNull());
    expect(document.querySelectorAll('.lock-card')).toHaveLength(0);
    expect(document.querySelectorAll('.member-banner')).toHaveLength(0);
    expect(document.querySelector('.page-footer')?.textContent?.trim()).toBe(
      'Profiles are estimates based on ingredients. Not medical advice.'
    );
  });
});
