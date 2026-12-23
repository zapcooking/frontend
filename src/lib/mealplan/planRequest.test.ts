/**
 * Request-level regression: a saved "pantry first" cooking preference
 * ranks recipes on the device but sends no pantry names to the AI provider.
 *
 * Runs the real chain with synthetic data:
 *   assemblePlanRequest → requestCheffyMealPlan (client, NIP-98 mocked)
 *   → POST /api/zappy/meal-plan (route, auth/membership/rate-limit mocked)
 *   → provider request (fetch captured, mocked completion).
 * The manual Use My Pantry run is the positive control: the same capture
 * does see the pantry names there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  hasActiveMembership: vi.fn(),
  checkPerIpRateLimit: vi.fn()
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('d'.repeat(64)) };
});
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: vi.fn(async () => 'Nostr synthetic') }));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ hasActiveMembership: mocks.hasActiveMembership }));
vi.mock('$lib/ipRateLimit.server', () => ({ checkPerIpRateLimit: mocks.checkPerIpRateLimit }));

import { assemblePlanRequest, planPantryMode } from './planRequest';
import { requestCheffyMealPlan } from './cheffyPlanClient';
import { emptyPlanningPreferences, type RecipeCandidate } from './generation';
import { POST as MEAL_PLAN } from '../../routes/api/zappy/meal-plan/+server';

// Synthetic pantry. The marker is a name no recipe uses, so it can only
// reach the wire through pantry data.
const PANTRY_MARKER = 'zcpriv-pantry-saffron-7f3a';
const PANTRY = [
  { name: 'Rice', normalizedName: 'rice' },
  { name: 'Eggs', normalizedName: 'egg' },
  { name: PANTRY_MARKER, normalizedName: PANTRY_MARKER }
];

const CANDIDATES: RecipeCandidate[] = [
  { a: '30023:pk:braise', title: 'Wine Braise', tags: ['dinner'], ingredients: ['beef', 'red wine', 'carrot'] },
  { a: '30023:pk:tacos', title: 'Fish Tacos', tags: ['dinner'], ingredients: ['cod', 'tortilla', 'lime'] },
  { a: '30023:pk:fried-rice', title: 'Fried Rice', tags: [], ingredients: ['rice', 'egg', 'scallion'] }
];

function input(opts: { manual: boolean; saved: boolean }) {
  return {
    base: {
      weekId: '2026-W51',
      days: ['mon' as const, 'tue' as const],
      mealSlots: ['dinner' as const],
      preferences: { styles: [] },
      strategy: 'fill-empty' as const,
      occupiedSlots: []
    },
    candidates: CANDIDATES,
    planningPreferences: { ...emptyPlanningPreferences(), usePantry: opts.manual },
    filter: { mealSlots: ['dinner' as const] },
    savedPantryFirst: opts.saved,
    pantryItems: PANTRY
  };
}

const clientBodies: any[] = [];
const providerBodies: any[] = [];

beforeEach(() => {
  clientBodies.length = 0;
  providerBodies.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: 'd'.repeat(64) });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
  mocks.checkPerIpRateLimit.mockReset().mockResolvedValue({ allowed: true });
  vi.stubGlobal('window', { location: { origin: 'https://zap.cooking' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === '/api/zappy/meal-plan') {
        clientBodies.push(JSON.parse(String(init.body)));
        return MEAL_PLAN({
          request: new Request('https://zap.cooking/api/zappy/meal-plan', {
            method: 'POST',
            headers: init.headers as Record<string, string>,
            body: init.body
          }),
          platform: {
            env: { OPENAI_API_KEY: 'k', MEMBERSHIP_ENABLED: 'true', RELAY_API_SECRET: 's' }
          },
          getClientAddress: () => '203.0.113.9'
        } as any);
      }
      if (String(url).startsWith('https://api.openai.com/')) {
        providerBodies.push(JSON.parse(String(init.body)));
        const meals = [
          { day: 'mon', slot: 'dinner', a: '30023:pk:fried-rice', title: 'Fried Rice' },
          { day: 'tue', slot: 'dinner', a: '30023:pk:tacos', title: 'Fish Tacos' }
        ];
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ meals }) } }] }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    })
  );
});

describe('saved "pantry first" preference alone', () => {
  it('ranks pantry matches first on the device', () => {
    const off = assemblePlanRequest(input({ manual: false, saved: false }))!;
    const saved = assemblePlanRequest(input({ manual: false, saved: true }))!;
    expect(off.candidates[0].a).not.toBe('30023:pk:fried-rice');
    expect(saved.candidates[0].a).toBe('30023:pk:fried-rice');
  });

  it('sends no pantry names: client body and provider request', async () => {
    const request = assemblePlanRequest(input({ manual: false, saved: true }))!;
    const result = await requestCheffyMealPlan(request);
    expect(result.ok).toBe(true);

    expect(clientBodies).toHaveLength(1);
    const body = clientBodies[0];
    expect(body).not.toHaveProperty('pantryIngredients');
    expect(body).not.toHaveProperty('prioritizePantry');
    expect(body.planningPreferences?.usePantry).not.toBe(true);
    for (const c of body.candidates) expect(c).not.toHaveProperty('pantry');

    const clientWire = JSON.stringify(body);
    expect(clientWire).not.toContain(PANTRY_MARKER);
    expect(clientWire).not.toMatch(/pantry/i);

    expect(providerBodies).toHaveLength(1);
    const providerWire = JSON.stringify(providerBodies[0]);
    expect(providerWire).not.toContain(PANTRY_MARKER);
    // The system prompt always mentions pantry data in general terms; the
    // per-request parts (user message) must carry none of it.
    const userTurn = providerBodies[0].messages
      .filter((m: { role: string }) => m.role === 'user')
      .map((m: { content: unknown }) => JSON.stringify(m.content))
      .join('\n');
    expect(userTurn).not.toMatch(/pantry/i);
    expect(providerWire).not.toContain('Pantry ingredients the user already has');
    expect(providerWire).not.toMatch(/pantry=\d/);
  });

  it('empty pantry: nothing to rank, nothing sent, no error', () => {
    const req = assemblePlanRequest({ ...input({ manual: false, saved: true }), pantryItems: [] })!;
    expect(planPantryMode({ manualUsePantry: false, savedPantryFirst: true, pantryCount: 0 })).toBe('off');
    expect(req.pantryIngredients).toBeUndefined();
    expect(req.candidates.every((c) => !c.pantry)).toBe(true);
  });
});

describe('manual Use My Pantry (positive control, unchanged behavior)', () => {
  it('sends pantry names, with or without the saved preference', async () => {
    for (const saved of [false, true]) {
      clientBodies.length = 0;
      providerBodies.length = 0;
      const request = assemblePlanRequest(input({ manual: true, saved }))!;
      expect(request.prioritizePantry).toBe(true);
      expect(request.pantryIngredients).toEqual(['Rice', 'Eggs', PANTRY_MARKER]);
      expect(request.candidates.some((c) => c.pantry)).toBe(true);
      const result = await requestCheffyMealPlan(request);
      expect(result.ok).toBe(true);
      expect(JSON.stringify(clientBodies[0])).toContain(PANTRY_MARKER);
      expect(JSON.stringify(providerBodies[0])).toContain(PANTRY_MARKER);
      expect(JSON.stringify(providerBodies[0])).toContain('Pantry ingredients the user already has');
    }
  });
});

describe('flag off / no preference', () => {
  it('matches the pre-beta request shape (no pantry fields)', () => {
    const req = assemblePlanRequest(input({ manual: false, saved: false }))!;
    expect(req.prioritizePantry).toBeUndefined();
    expect(req.pantryIngredients).toBeUndefined();
    expect(req.planningPreferences).toBeUndefined();
    expect(req.candidates.every((c) => !c.pantry)).toBe(true);
  });
});
