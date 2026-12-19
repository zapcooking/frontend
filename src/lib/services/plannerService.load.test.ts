import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/services/relayRecheck', () => ({ readCurrent: vi.fn() }));
vi.mock('$lib/services/ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: async (_pk: string, text: string) => text,
  detectEncryptionMethod: () => 'nip44'
}));

import { userPublickey } from '$lib/nostr';
import { readOwnRecords } from '$lib/services/ownRecords';
import { createEmptyMealPlan, serializeMealPlan } from '$lib/mealplan/schema';
import { fetchMealPlans } from './plannerService';

const account = userPublickey as unknown as ReturnType<typeof writable<string>>;
const read = vi.mocked(readOwnRecords);
type Events = Awaited<ReturnType<typeof readOwnRecords>>['events'];
const WEEKS = ['2026-W28', '2026-W29', '2026-W30'];
const saved = (weekId: string) =>
  ({
    tags: [['d', `mealplan-${weekId}`]],
    content: serializeMealPlan(createEmptyMealPlan(weekId))
  }) as unknown as Events[number];
const statuses = async () => {
  const results = await fetchMealPlans(WEEKS);
  return WEEKS.map((w) => results.get(w)?.status ?? 'none');
};

beforeEach(() => account.set('a'.repeat(64)));

describe('fetchMealPlans', () => {
  it('says a week has no plan only when relays confirm it', async () => {
    read.mockResolvedValue({ events: [], complete: true });
    expect(await statuses()).toEqual(['none', 'none', 'none']);
    read.mockResolvedValue({ events: [], complete: false });
    expect(await statuses()).toEqual(['unavailable', 'unavailable', 'unavailable']);
  });

  it('keeps the weeks that came back when the others did not', async () => {
    read.mockResolvedValue({ events: [saved('2026-W29')], complete: false });
    expect(await statuses()).toEqual(['unavailable', 'ok', 'unavailable']);
    read.mockResolvedValue({ events: [saved('2026-W29')], complete: true });
    expect(await statuses()).toEqual(['none', 'ok', 'none']);
  });

  it('never says there is no plan when nobody is signed in', async () => {
    account.set('');
    expect(await statuses()).toEqual(['unavailable', 'unavailable', 'unavailable']);
  });
});
