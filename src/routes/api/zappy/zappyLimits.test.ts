/**
 * Member request-limit tests for POST /api/zappy and non-dev membership-flag
 * gating tests across /api/zappy/ask-photo, /scan, /note-review, and /meal-plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../../../test/rateDatabase';
import { CHEFFY_MEMBER_LIMITS } from '$lib/server/ai/rateLimits.server';
import { CHEFFY_TRY_AGAIN_LINE } from '$lib/cheffy';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn(),
  hasActiveMembership: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({
  checkMembership: mocks.checkMembership,
  hasActiveMembership: mocks.hasActiveMembership
}));

import { POST as ZAPPY } from './+server';
import { POST as ASK_PHOTO } from './ask-photo/+server';
import { POST as SCAN } from './scan/+server';
import { POST as NOTE_REVIEW } from './note-review/+server';
import { POST as MEAL_PLAN } from './meal-plan/+server';

const MEMBER = 'a'.repeat(64);
const fetchMock = vi.fn();
let db: ReturnType<typeof createRateDatabase>;

function zappyEvent(
  body: unknown,
  opts: { env?: Record<string, unknown>; auth?: boolean } = {}
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.Authorization = 'Nostr synthetic';
  return {
    request: new Request('https://zap.cooking/api/zappy', {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    }),
    getClientAddress: () => '203.0.113.1',
    platform: {
      env: opts.env ?? {
        OPENAI_API_KEY: 'test-key',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'relay-secret',
        SCHEDULER_DB: db
      }
    }
  } as Parameters<typeof ZAPPY>[0];
}

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createRateDatabase();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'Try roasting the carrots first.' } }]
    })
  );
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/zappy member request limits', () => {
  it('enforces per-member hourly limit with 429 and Retry-After', async () => {
    for (let i = 0; i < CHEFFY_MEMBER_LIMITS.perHour; i++) {
      expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'Hello' }))).status).toBe(200);
    }
    const limited = await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'Hello' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3600');
    expect(await limited.json()).toMatchObject({
      ok: false,
      code: 'RATE_LIMITED',
      retryAfter: 3600
    });
    expect(fetchMock).toHaveBeenCalledTimes(CHEFFY_MEMBER_LIMITS.perHour);
  });

  it('enforces the member site-wide daily ceiling without logging pubkeys', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '1'.repeat(64) });
    expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'Hello' }))).status).toBe(200);
    for (const row of db.rows('rate_counts')) {
      if (String(row.key).startsWith(`${CHEFFY_MEMBER_LIMITS.siteScope}:`)) {
        await db
          .prepare('UPDATE rate_counts SET count = ? WHERE key = ?')
          .bind(CHEFFY_MEMBER_LIMITS.sitePerDay - 1, row.key)
          .run();
      }
    }

    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '2'.repeat(64) });
    expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'Hello' }))).status).toBe(200);

    const extraPubkey = '3'.repeat(64);
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
    const limited = await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'Hello' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('86400');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${CHEFFY_MEMBER_LIMITS.siteScope}`
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(extraPubkey);
  });

  it('returns 503 without calling AI when SCHEDULER_DB is unavailable', async () => {
    const res = await ZAPPY(
      zappyEvent(
        { mode: 'chat', prompt: 'Hello' },
        {
          env: {
            OPENAI_API_KEY: 'test-key',
            MEMBERSHIP_ENABLED: 'true',
            RELAY_API_SECRET: 'relay-secret'
          }
        }
      )
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      code: 'TRY_AGAIN',
      error: CHEFFY_TRY_AGAIN_LINE
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not count rejected 400, 401, or 403 requests', async () => {
    expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: '' }))).status).toBe(400);

    mocks.verifyNip98.mockResolvedValueOnce({ ok: false, reason: 'bad' });
    expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'hi' }))).status).toBe(401);

    mocks.checkMembership.mockResolvedValueOnce({
      state: 'inactive',
      found: false,
      reason: 'not-found'
    });
    expect((await ZAPPY(zappyEvent({ mode: 'chat', prompt: 'hi' }))).status).toBe(403);

    expect(db.rows('rate_counts')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('zappy/* non-dev membership flag gating', () => {
  const routes = [
    {
      name: '/api/zappy/ask-photo',
      handler: ASK_PHOTO,
      url: 'https://zap.cooking/api/zappy/ask-photo',
      body: { image: '/9j/4AAQSkZJRg', question: 'what is this?' }
    },
    {
      name: '/api/zappy/scan',
      handler: SCAN,
      url: 'https://zap.cooking/api/zappy/scan',
      body: { image: '/9j/4AAQSkZJRg' }
    },
    {
      name: '/api/zappy/note-review',
      handler: NOTE_REVIEW,
      url: 'https://zap.cooking/api/zappy/note-review',
      body: { imageUrl: 'https://image.nostr.build/dish.jpg', mode: 'comment' }
    },
    {
      name: '/api/zappy/meal-plan',
      handler: MEAL_PLAN,
      url: 'https://zap.cooking/api/zappy/meal-plan',
      body: {
        weekId: '2026-W34',
        days: ['mon'],
        mealSlots: ['dinner'],
        strategy: 'fill-empty',
        candidates: [
          { a: '30023:pk:salmon', title: 'Salmon', tags: ['dinner'], ingredients: ['salmon'] }
        ],
        occupiedSlots: []
      }
    }
  ] as const;

  for (const route of routes) {
    for (const enabled of [undefined, 'false']) {
      it(`${route.name} returns 503 outside local dev when MEMBERSHIP_ENABLED is ${String(enabled)}`, async () => {
        const res = await route.handler({
          request: new Request(route.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
            body: JSON.stringify(route.body)
          }),
          getClientAddress: () => '203.0.113.1',
          platform: {
            env: {
              OPENAI_API_KEY: 'test-key',
              ...(enabled !== undefined ? { MEMBERSHIP_ENABLED: enabled } : {}),
              RELAY_API_SECRET: 'relay-secret',
              SCHEDULER_DB: db
            }
          }
        } as any);
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe('MEMBERSHIP_UNAVAILABLE');
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }
  }

  for (const route of routes.filter((r) => r.name === '/api/zappy/scan' || r.name === '/api/zappy/meal-plan')) {
    it(`${route.name} returns 503 when MEMBERSHIP_ENABLED=true without RELAY_API_SECRET`, async () => {
      const res = await route.handler({
        request: new Request(route.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
          body: JSON.stringify(route.body)
        }),
        getClientAddress: () => '203.0.113.1',
        platform: {
          env: {
            OPENAI_API_KEY: 'test-key',
            MEMBERSHIP_ENABLED: 'true',
            SCHEDULER_DB: db
          }
        }
      } as any);
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe('MEMBERSHIP_UNAVAILABLE');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});
