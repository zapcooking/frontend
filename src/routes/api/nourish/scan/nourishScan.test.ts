/**
 * Route tests for POST /api/nourish/scan: authentication, membership gating,
 * image and text sizing, and per-member/site-wide request limits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRateDatabase } from '../../../../test/rateDatabase';
import { NOURISH_SCAN_LIMITS } from '$lib/server/ai/rateLimits.server';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/nourish/scan';
const MEMBER = 'a'.repeat(64);
const fetchMock = vi.fn();
let db: ReturnType<typeof createRateDatabase>;

const validAiReply = () =>
  Response.json({
    choices: [
      {
        message: {
          content: JSON.stringify({
            gut: { score: 7, label: 'Strong', reason: 'fiber' },
            protein: { score: 6, label: 'Moderate', reason: 'lentils' },
            realFood: { score: 8, label: 'Strong', reason: 'whole' },
            antiInflammatory: { score: 6, label: 'Moderate', reason: 'spices' },
            bloodSugar: { score: 6, label: 'Moderate', reason: 'balanced' },
            immuneSupportive: { score: 6, label: 'Moderate', reason: 'alliums' },
            brainHealth: { score: 6, label: 'Moderate', reason: 'greens' },
            heartHealth: { score: 7, label: 'Strong', reason: 'fiber' },
            kidFriendly: { score: 6, label: 'Moderate', reason: 'mild' },
            summary: 'Balanced lentil soup.',
            quick_take: 'Whole-food fiber and plant protein.',
            ingredients: [],
            improvements: []
          })
        }
      }
    ]
  });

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
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createRateDatabase();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(async () => validAiReply());
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MEMBER });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/nourish/scan auth and membership gating', () => {
  it('returns 401 on invalid NIP-98 without calling AI or counting', async () => {
    mocks.verifyNip98.mockResolvedValue({ ok: false, reason: 'missing-header' });
    const res = await POST(makeEvent({ text: 'lentil soup' }));
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 403 for non-members without calling AI or counting', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
    const res = await POST(makeEvent({ text: 'lentil soup' }));
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('returns 503 when membership lookup is unknown or secret is missing', async () => {
    mocks.checkMembership.mockResolvedValue({ state: 'unknown', reason: 'pantry down' });
    const unknownRes = await POST(makeEvent({ text: 'lentil soup' }));
    expect(unknownRes.status).toBe(503);
    expect((await unknownRes.json()).code).toBe('TRY_AGAIN');

    const missingSecret = await POST(
      makeEvent({ text: 'lentil soup' }, {
        env: { OPENAI_API_KEY: 'test-key', MEMBERSHIP_ENABLED: 'true', SCHEDULER_DB: db }
      })
    );
    expect(missingSecret.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  for (const enabled of [undefined, 'false']) {
    it(`returns 503 outside local dev when MEMBERSHIP_ENABLED is ${String(enabled)}`, async () => {
      const res = await POST(
        makeEvent({ text: 'lentil soup' }, {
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

describe('POST /api/nourish/scan input sizing', () => {
  it('trims long text to 2,000 characters instead of rejecting', async () => {
    const res = await POST(makeEvent({ text: 'x'.repeat(3500) }));
    expect(res.status).toBe(200);
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    const prompt = sent.messages[0].content as string;
    expect(prompt).toContain('x'.repeat(2000));
    expect(prompt).not.toContain('x'.repeat(2001));
  });

  it('rejects images larger than 14 MiB base64 without calling AI or counting', async () => {
    const oversized = `data:image/jpeg;base64,${'A'.repeat(14 * 1024 * 1024)}`;
    const res = await POST(makeEvent({ imageData: oversized }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('10MB');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows('rate_counts')).toHaveLength(0);
  });

  it('accepts a 10 MiB binary image expanded to base64', async () => {
    const encodedLen = 4 * Math.ceil((10 * 1024 * 1024) / 3);
    const imageData = `data:image/jpeg;base64,${'A'.repeat(encodedLen)}`;
    const res = await POST(makeEvent({ imageData }));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps NourishPhotoInput aligned to the 10 MB file check', () => {
    const source = readFileSync('src/components/nourish/NourishPhotoInput.svelte', 'utf8');
    expect(source).toContain('const MAX_SIZE = 10 * 1024 * 1024;');
    expect(source).toContain('under 10MB');
  });

  it('inserts scan text literally without changing outgoing prompt length', async () => {
    const plain = 'a'.repeat(2000);
    const special = '$`'.repeat(1000);

    expect((await POST(makeEvent({ text: plain }))).status).toBe(200);
    expect((await POST(makeEvent({ text: special }))).status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    const firstPrompt = String(firstBody.messages[0].content);
    const secondPrompt = String(secondBody.messages[0].content);

    expect(secondPrompt).toContain(special);
    expect(secondPrompt.length).toBe(firstPrompt.length);
  });
});

describe('POST /api/nourish/scan request limits', () => {
  it('enforces per-member hourly limit with 429 and Retry-After', async () => {
    for (let i = 0; i < NOURISH_SCAN_LIMITS.perHour; i++) {
      expect((await POST(makeEvent({ text: 'lentil soup' }))).status).toBe(200);
    }
    const limited = await POST(makeEvent({ text: 'lentil soup' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3600');
    expect(await limited.json()).toMatchObject({
      success: false,
      code: 'RATE_LIMITED',
      retryAfter: 3600
    });
    expect(fetchMock).toHaveBeenCalledTimes(NOURISH_SCAN_LIMITS.perHour);
  });

  it('enforces the site-wide daily ceiling across distinct members without logging pubkeys', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < NOURISH_SCAN_LIMITS.sitePerDay; i++) {
      mocks.verifyNip98.mockResolvedValueOnce({
        ok: true,
        pubkey: String(i + 1).padStart(64, '0')
      });
      expect((await POST(makeEvent({ text: 'lentil soup' }))).status).toBe(200);
    }
    const extraPubkey = 'e'.repeat(64);
    mocks.verifyNip98.mockResolvedValueOnce({ ok: true, pubkey: extraPubkey });
    const limited = await POST(makeEvent({ text: 'lentil soup' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('86400');
    expect(fetchMock).toHaveBeenCalledTimes(NOURISH_SCAN_LIMITS.sitePerDay);
    expect(warn).toHaveBeenCalledWith(
      `[rateLimit] sitewide cap reached: ${NOURISH_SCAN_LIMITS.siteScope}`
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(extraPubkey);
  });

  it('returns 503 without calling AI when SCHEDULER_DB is unavailable', async () => {
    const res = await POST(
      makeEvent({ text: 'lentil soup' }, {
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
