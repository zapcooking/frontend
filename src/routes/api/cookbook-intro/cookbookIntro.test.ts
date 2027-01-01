/**
 * Route tests for POST /api/cookbook-intro: authentication, membership gating,
 * field bounding, raw body size cap, and per-member/site-wide request limits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../../../test/rateDatabase';
import { COOKBOOK_INTRO_LIMITS } from '$lib/server/ai/rateLimits.server';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/cookbook-intro';
const MEMBER = 'a'.repeat(64);
const fetchMock = vi.fn();
let db: ReturnType<typeof createRateDatabase>;

function makeEvent(
  body: unknown,
  opts: { env?: Record<string, unknown>; rawBody?: string } = {}
) {
  const request = new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
    body: opts.rawBody ?? JSON.stringify(body)
  });
  return {
    request,
    platform: {
      env: opts.env ?? {
        OPENAI_API_KEY: 'test-key',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'relay-secret',
        SCHEDULER_DB: db
      }
    }
  } as Parameters<typeof POST>[0];
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    packTitle: 'Weeknight Suppers',
    packDescription: 'Simple recipes for busy evenings.',
    creatorName: 'Alex',
    recipeCount: 4,
    recipeTitles: ['Tomato Soup', 'Bean Stew'],
    ...overrides
  };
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
      choices: [{ message: { content: 'A warm collection of weeknight favorites.' } }]
    })
  );
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/cookbook-intro auth and membership gating', () => {
  it('returns 401 on invalid NIP-98 without calling AI or counting', async () => {
    mocks.verifyNip98.mockResolvedValue({ ok: false, reason: 'invalid-signature' });
    const res = await POST(makeEvent(validBody()));
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 403 for non-members without calling AI or counting', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
    const res = await POST(makeEvent(validBody()));
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 503 when membership lookup is unknown', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'unknown', reason: 'timeout' });
    const res = await POST(makeEvent(validBody()));
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('TRY_AGAIN');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 503 when RELAY_API_SECRET is missing', async () => {
    const res = await POST(
      makeEvent(validBody(), {
        env: { OPENAI_API_KEY: 'test-key', MEMBERSHIP_ENABLED: 'true', SCHEDULER_DB: db }
      })
    );
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  for (const enabled of [undefined, 'false']) {
    it(`returns 503 outside local dev when MEMBERSHIP_ENABLED is ${String(enabled)}`, async () => {
      const res = await POST(
        makeEvent(validBody(), {
          env: {
            OPENAI_API_KEY: 'test-key',
            ...(enabled !== undefined ? { MEMBERSHIP_ENABLED: enabled } : {}),
            RELAY_API_SECRET: 'relay-secret',
            SCHEDULER_DB: db
          }
        })
      );
      expect(res.status).toBe(503);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});

describe('POST /api/cookbook-intro input bounds', () => {
  it('trims long text fields instead of returning 400', async () => {
    const res = await POST(
      makeEvent(
        validBody({
          packTitle: 'T'.repeat(350),
          creatorName: 'C'.repeat(250),
          packDescription: 'D'.repeat(3000),
          recipeTitles: Array.from({ length: 15 }, (_, i) => `R${i}-${'x'.repeat(250)}`)
        })
      )
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    const userText = sent.messages[1].content as string;
    expect(userText).toContain(`Pack title: ${'T'.repeat(200)}`);
    expect(userText).not.toContain('T'.repeat(201));
    expect(userText).toContain(`Curated by: ${'C'.repeat(120)}`);
    expect(userText).not.toContain('C'.repeat(121));
    expect(userText).toContain('D'.repeat(2000));
    expect(userText).not.toContain('D'.repeat(2001));
    expect(userText).not.toContain('R10-');
    expect(userText).not.toContain('x'.repeat(201));
  });

  it('rejects raw bodies above 64 KiB with 400 and no AI call or count', async () => {
    const rawBody = JSON.stringify(validBody({ packDescription: 'a'.repeat(70 * 1024) }));
    const res = await POST(makeEvent(null, { rawBody }));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 400 on missing packTitle without incrementing rate_counts', async () => {
    const res = await POST(makeEvent(validBody({ packTitle: '' })));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });
});

describe('POST /api/cookbook-intro request limits', () => {
  it('enforces the per-member hourly limit with 429 and Retry-After', async () => {
    for (let i = 0; i < COOKBOOK_INTRO_LIMITS.perHour; i++) {
      expect((await POST(makeEvent(validBody()))).status).toBe(200);
    }
    const limited = await POST(makeEvent(validBody()));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3600');
    expect(await limited.json()).toMatchObject({
      success: false,
      code: 'RATE_LIMITED',
      retryAfter: 3600
    });
    expect(fetchMock).toHaveBeenCalledTimes(COOKBOOK_INTRO_LIMITS.perHour);
  });

  it('enforces the site-wide daily ceiling across distinct members without logging pubkeys', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Seed 99 site-wide counts by sending requests from distinct members.
    for (let i = 0; i < COOKBOOK_INTRO_LIMITS.sitePerDay; i++) {
      mocks.verifyNip98.mockResolvedValueOnce({
        ok: true,
        pubkey: String(i + 1).padStart(64, '0')
      });
      expect((await POST(makeEvent(validBody()))).status).toBe(200);
    }
    const extraPubkey = 'e'.repeat(64);
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
    const limited = await POST(makeEvent(validBody()));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('86400');
    expect(fetchMock).toHaveBeenCalledTimes(COOKBOOK_INTRO_LIMITS.sitePerDay);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${COOKBOOK_INTRO_LIMITS.siteScope}`
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(extraPubkey);
  });

  it('returns 503 without calling AI when SCHEDULER_DB is unavailable', async () => {
    const res = await POST(
      makeEvent(validBody(), {
        env: {
          OPENAI_API_KEY: 'test-key',
          MEMBERSHIP_ENABLED: 'true',
          RELAY_API_SECRET: 'relay-secret'
        }
      })
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ success: false, code: 'TRY_AGAIN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
