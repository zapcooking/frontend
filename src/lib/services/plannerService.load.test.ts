import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
const published = vi.fn();
/** Each decrypt, with its options. */
const decrypted: Array<[string, unknown]> = [];
/** Who the signer signs as. */
let signer = 'a'.repeat(64);
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: {},
  NDKEvent: class {
    pubkey = '';
    async sign() {
      this.pubkey = signer;
    }
    async publish() {
      published(this);
    }
  }
}));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ signer: {} }),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/services/relayRecheck', () => ({ readCurrent: vi.fn() }));
vi.mock('$lib/services/ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: async (_pk: string, text: string) => ({ ciphertext: text }),
  decrypt: async (_pk: string, text: string, _method: string, options?: unknown) => {
    decrypted.push([text, options]);
    return text;
  },
  detectEncryptionMethod: () => 'nip44'
}));

import { askAgain } from '$lib/askAgain';
import { userPublickey } from '$lib/nostr';
import { readOwnRecords } from '$lib/services/ownRecords';
import { createEmptyMealPlan, serializeMealPlan } from '$lib/mealplan/schema';
import { fetchMealPlans, publishMealPlan, signMealPlan } from './plannerService';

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
  it('Retry asks again about the week on screen, first, and not about its neighbors', async () => {
    const events = WEEKS.map(saved);
    read.mockResolvedValue({ events, complete: true });
    const again = askAgain();
    decrypted.length = 0;
    await fetchMealPlans(WEEKS, { again, weekId: WEEKS[1] });
    expect(decrypted).toEqual([
      [events[1].content, { again }],
      [events[0].content, { alongside: again }],
      [events[2].content, { alongside: again }]
    ]);
    decrypted.length = 0;
    await fetchMealPlans(WEEKS);
    expect(decrypted.map(([, options]) => options)).toEqual([undefined, undefined, undefined]);
  });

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

  it('a week whose days have the wrong shape did not open, and its neighbors did', async () => {
    const events = WEEKS.map(saved);
    const plan = createEmptyMealPlan(WEEKS[1]);
    for (const days of [[{ slots: {} }], 'monday', 7]) {
      events[1].content = JSON.stringify({ ...plan, days });
      read.mockResolvedValue({ events, complete: true });
      expect(await statuses()).toEqual(['ok', 'decrypt-failed', 'ok']);
    }
    events[1].content = JSON.stringify({ ...plan, days: null });
    expect(await statuses()).toEqual(['ok', 'ok', 'ok']);
  });

  it('never says there is no plan when nobody is signed in', async () => {
    account.set('');
    expect(await statuses()).toEqual(['unavailable', 'unavailable', 'unavailable']);
  });
});

it('publishes nothing when the account changes while the signer is asking', async () => {
  const pubkey = 'a'.repeat(64);
  const save = async () =>
    publishMealPlan(
      await signMealPlan(createEmptyMealPlan(WEEKS[0]), { pubkey, after: 0 }),
      pubkey
    );
  signer = 'b'.repeat(64);
  await expect(save()).rejects.toThrow('account changed');
  expect(published).not.toHaveBeenCalled();
  signer = 'a'.repeat(64);
  await save();
  expect(published).toHaveBeenCalledTimes(1);
});
