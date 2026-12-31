/**
 * Request-limit, raw body cap, and membership-gating tests for POST /api/nourish.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools';
import { createRateDatabase } from '../../../test/rateDatabase';
import { NOURISH_SCORE_LIMITS } from '$lib/server/ai/rateLimits.server';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn(),
  runScoringPipeline: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));
vi.mock('$lib/nourish/scoringEngine.server', () => ({
  runScoringPipeline: mocks.runScoringPipeline
}));

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/nourish';
const MEMBER = 'a'.repeat(64);
const AUTHOR_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const SIGNED_RECIPE = finalizeEvent(
  {
    kind: 30023,
    created_at: 1700000100,
    tags: [
      ['d', 'lentil-stew'],
      ['title', 'Lentil Stew'],
      ['t', 'soup']
    ],
    content: '## Details\n- 🍽️ Servings: 4\n\n## Ingredients\n- 1 cup lentils\n- 2 carrots\n\n## Directions\n1. Cook until tender.'
  },
  AUTHOR_SK
);

class EmptyRelaySocket {
  static readonly OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    const [type, subId] = JSON.parse(raw);
    if (type === 'REQ') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) }));
    }
  }
  close() {}
}

let db: ReturnType<typeof createRateDatabase>;

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    eventId: SIGNED_RECIPE.id,
    recipeEvent: SIGNED_RECIPE,
    recipePubkey: SIGNED_RECIPE.pubkey,
    recipeDTag: 'lentil-stew',
    ...overrides
  };
}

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

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.stubGlobal('WebSocket', EmptyRelaySocket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createRateDatabase();
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.runScoringPipeline.mockReset().mockResolvedValue({
    ok: true,
    scores: {},
    improvements: [],
    ingredientSignals: [],
    audienceScores: {},
    macros: undefined,
    labels: []
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/nourish gating and body cap', () => {
  it('returns 503 when membership lookup is unknown or secret is missing', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'unknown', reason: 'timeout' });
    const unknownRes = await POST(makeEvent(validBody()));
    expect(unknownRes.status).toBe(503);
    expect((await unknownRes.json()).code).toBe('TRY_AGAIN');

    const missingSecret = await POST(
      makeEvent(validBody(), {
        env: { OPENAI_API_KEY: 'test-key', MEMBERSHIP_ENABLED: 'true', SCHEDULER_DB: db }
      })
    );
    expect(missingSecret.status).toBe(503);
    expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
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
      expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
    });
  }

  it('rejects raw bodies over 256 KiB with 400 and no AI call or count', async () => {
    const rawBody = JSON.stringify(validBody({ title: 'x'.repeat(270 * 1024) }));
    const res = await POST(makeEvent(null, { rawBody }));
    expect(res.status).toBe(400);
    expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('does not count rejected 400, 401, or 403 requests', async () => {
    expect((await POST(makeEvent(validBody({ recipeEvent: { kind: 1 } })))).status).toBe(400);

    mocks.verifyNip98.mockResolvedValueOnce({ ok: false, reason: 'bad' });
    expect((await POST(makeEvent(validBody()))).status).toBe(401);

    mocks.checkMembership.mockResolvedValueOnce({
      state: 'inactive',
      found: false,
      reason: 'not-found'
    });
    expect((await POST(makeEvent(validBody()))).status).toBe(403);

    expect(db.rows('rate_counts')).toHaveLength(0);
    expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
  });
});

describe('POST /api/nourish request limits', () => {
  it('enforces the per-member hourly limit with 429 and Retry-After', async () => {
    for (let i = 0; i < NOURISH_SCORE_LIMITS.perHour; i++) {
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
    expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(NOURISH_SCORE_LIMITS.perHour);
  });

  it('enforces the site-wide daily ceiling across distinct members', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Record one real request to establish the daily site-wide row, then raise it to ceiling - 1.
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '1'.repeat(64) });
    expect((await POST(makeEvent(validBody()))).status).toBe(200);
    const siteKey = db
      .rows('rate_counts')
      .map((r) => String(r.key))
      .find((k) => k.startsWith(`${NOURISH_SCORE_LIMITS.siteScope}:`));
    expect(siteKey).toBeDefined();
    for (const row of db.rows('rate_counts')) {
      if (String(row.key).startsWith(`${NOURISH_SCORE_LIMITS.siteScope}:`)) {
        await db
          .prepare('UPDATE rate_counts SET count = ? WHERE key = ?')
          .bind(NOURISH_SCORE_LIMITS.sitePerDay - 1, row.key)
          .run();
      }
    }

    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: '2'.repeat(64) });
    expect((await POST(makeEvent(validBody()))).status).toBe(200);

    const extraPubkey = '3'.repeat(64);
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
    const limited = await POST(makeEvent(validBody()));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('86400');
    expect(mocks.runScoringPipeline).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${NOURISH_SCORE_LIMITS.siteScope}`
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
    expect(mocks.runScoringPipeline).not.toHaveBeenCalled();
  });
});
