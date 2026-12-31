/**
 * Real-SQLite request limit, image/text size cap, and membership-gating tests for
 * POST /api/extract-recipe and POST /api/extract-recipe/public.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../../../test/rateDatabase';
import { EXTRACT_MEMBER_LIMITS, EXTRACT_URL_LIMITS } from '$lib/server/ai/rateLimits.server';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn(),
  parseRecipe: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));
vi.mock('$lib/parseRecipe.server', async () => ({
  ...(await vi.importActual('$lib/parseRecipe.server')),
  parseRecipe: mocks.parseRecipe
}));

import { POST as EXTRACT } from './+server';
import { POST as EXTRACT_PUBLIC } from './public/+server';

const ENDPOINT = 'https://zap.cooking/api/extract-recipe';
const PUBLIC_ENDPOINT = 'https://zap.cooking/api/extract-recipe/public';
const MEMBER = 'a'.repeat(64);
let db: ReturnType<typeof createRateDatabase>;

const MOCK_RECIPE = {
  title: 'Test Recipe',
  summary: '',
  chefsnotes: '',
  preptime: '',
  cooktime: '',
  servings: '',
  ingredients: [],
  directions: [],
  tags: [],
  imageUrls: []
};

function makeEvent(
  body: unknown,
  opts: {
    url?: string;
    ip?: string;
    auth?: boolean;
    env?: Record<string, unknown>;
    rawBody?: string;
  } = {}
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.Authorization = 'Nostr synthetic';
  const request = new Request(opts.url ?? ENDPOINT, {
    method: 'POST',
    headers,
    body: opts.rawBody ?? JSON.stringify(body)
  });
  return {
    request,
    getClientAddress: () => opts.ip ?? '203.0.113.10',
    platform: {
      env: opts.env ?? {
        OPENAI_API_KEY: 'test-key',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'relay-secret',
        SCHEDULER_DB: db
      }
    }
  } as Parameters<typeof EXTRACT>[0];
}

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createRateDatabase();
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.parseRecipe.mockReset().mockResolvedValue({ ok: true, recipe: MOCK_RECIPE });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/extract-recipe membership gating', () => {
  it('returns 503 when RELAY_API_SECRET is missing on image/text paths', async () => {
    const res = await EXTRACT(
      makeEvent({ type: 'text', textData: '1 cup rice' }, {
        env: { OPENAI_API_KEY: 'test-key', MEMBERSHIP_ENABLED: 'true', SCHEDULER_DB: db }
      })
    );
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('AI_UNAVAILABLE');
    expect(mocks.parseRecipe).not.toHaveBeenCalled();
  });

  it('returns 503 when membership lookup is unknown', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'unknown', reason: 'network' });
    const res = await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }));
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('AI_UNAVAILABLE');
    expect(mocks.parseRecipe).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  for (const enabled of [undefined, 'false']) {
    it(`returns 503 outside local dev when MEMBERSHIP_ENABLED is ${String(enabled)}`, async () => {
      const res = await EXTRACT(
        makeEvent({ type: 'image', imageData: 'data:image/jpeg;base64,abc' }, {
          env: {
            OPENAI_API_KEY: 'test-key',
            ...(enabled !== undefined ? { MEMBERSHIP_ENABLED: enabled } : {}),
            RELAY_API_SECRET: 'relay-secret',
            SCHEDULER_DB: db
          }
        })
      );
      expect(res.status).toBe(503);
      expect(mocks.parseRecipe).not.toHaveBeenCalled();
    });
  }
});

describe('POST /api/extract-recipe input caps', () => {
  it('rejects imageData over 28,000,000 chars without calling AI or counting', async () => {
    const res = await EXTRACT(
      makeEvent({ type: 'image', imageData: `data:image/jpeg;base64,${'A'.repeat(28_000_000)}` })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_REQUEST');
    expect(mocks.parseRecipe).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('accepts a 15 MiB image data URL (matching mobile prep ceiling)', async () => {
    const dataUrl = `data:image/jpeg;base64,${'A'.repeat(15 * 1024 * 1024 - 23)}`;
    const res = await EXTRACT(makeEvent({ type: 'image', imageData: dataUrl }));
    expect(res.status).toBe(200);
    expect(mocks.parseRecipe).toHaveBeenCalledTimes(1);
  });

  it('rejects textData over 10,000 chars with TEXT_TOO_LONG without counting', async () => {
    const res = await EXTRACT(makeEvent({ type: 'text', textData: 'a'.repeat(10_001) }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('TEXT_TOO_LONG');
    expect(mocks.parseRecipe).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('does not count rejected 401 or 403 requests', async () => {
    expect((await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }, { auth: false }))).status).toBe(401);
    mocks.checkMembership.mockResolvedValueOnce({
      state: 'inactive',
      found: false,
      reason: 'not-found'
    });
    expect((await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }))).status).toBe(403);
    expect(db.rows('rate_counts')).toHaveLength(0);
  });
});

describe('POST /api/extract-recipe member and link-import limits', () => {
  it('enforces per-member hourly cap for image and text extraction', async () => {
    for (let i = 0; i < EXTRACT_MEMBER_LIMITS.perHour; i++) {
      const payload =
        i % 2 === 0
          ? { type: 'text', textData: '1 cup rice' }
          : { type: 'image', imageData: 'data:image/jpeg;base64,abc' };
      expect((await EXTRACT(makeEvent(payload))).status).toBe(200);
    }
    const limited = await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3600');
    expect(await limited.json()).toMatchObject({
      success: false,
      code: 'RATE_LIMITED',
      retryAfter: 3600
    });
    expect(mocks.parseRecipe).toHaveBeenCalledTimes(EXTRACT_MEMBER_LIMITS.perHour);
  });

  it('enforces the member site-wide daily cap without logging pubkeys', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '1'.repeat(64) });
    expect((await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }))).status).toBe(200);
    for (const row of db.rows('rate_counts')) {
      if (String(row.key).startsWith(`${EXTRACT_MEMBER_LIMITS.siteScope}:`)) {
        await db
          .prepare('UPDATE rate_counts SET count = ? WHERE key = ?')
          .bind(EXTRACT_MEMBER_LIMITS.sitePerDay - 1, row.key)
          .run();
      }
    }
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '2'.repeat(64) });
    expect((await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }))).status).toBe(200);

    const extraPubkey = '3'.repeat(64);
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
    const limited = await EXTRACT(makeEvent({ type: 'text', textData: '1 cup rice' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('86400');
    expect(mocks.parseRecipe).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${EXTRACT_MEMBER_LIMITS.siteScope}`
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(extraPubkey);
  });

  it('returns 503 for image/text extraction when SCHEDULER_DB is unavailable', async () => {
    const res = await EXTRACT(
      makeEvent({ type: 'text', textData: '1 cup rice' }, {
        env: {
          OPENAI_API_KEY: 'test-key',
          MEMBERSHIP_ENABLED: 'true',
          RELAY_API_SECRET: 'relay-secret'
        }
      })
    );
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('AI_UNAVAILABLE');
    expect(mocks.parseRecipe).not.toHaveBeenCalled();
  });

  it('shares the site-wide daily link-import cap across /extract-recipe and /public', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      (
        await EXTRACT_PUBLIC(
          makeEvent({ url: 'https://example.com/r1' }, { url: PUBLIC_ENDPOINT, ip: '203.0.113.1', auth: false })
        )
      ).status
    ).toBe(200);

    for (const row of db.rows('rate_counts')) {
      if (String(row.key).startsWith(`${EXTRACT_URL_LIMITS.siteScope}:`)) {
        await db
          .prepare('UPDATE rate_counts SET count = ? WHERE key = ?')
          .bind(EXTRACT_URL_LIMITS.sitePerDay - 1, row.key)
          .run();
      }
    }

    expect(
      (
        await EXTRACT(
          makeEvent({ type: 'url', url: 'https://example.com/r2' }, { ip: '203.0.113.2', auth: false })
        )
      ).status
    ).toBe(200);

    const limitedPublic = await EXTRACT_PUBLIC(
      makeEvent({ url: 'https://example.com/r3' }, { url: PUBLIC_ENDPOINT, ip: '203.0.113.3', auth: false })
    );
    expect(limitedPublic.status).toBe(429);
    expect(limitedPublic.headers.get('Retry-After')).toBe('86400');

    const limitedAuthedUrl = await EXTRACT(
      makeEvent({ type: 'url', url: 'https://example.com/r4' }, { ip: '203.0.113.4', auth: false })
    );
    expect(limitedAuthedUrl.status).toBe(429);
    expect(limitedAuthedUrl.headers.get('Retry-After')).toBe('86400');
    expect(mocks.parseRecipe).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${EXTRACT_URL_LIMITS.siteScope}`
    );
  });
});
