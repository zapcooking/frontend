import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../../../test/rateDatabase';
import {
  CHEFFY_MEMBER_LIMITS,
  COOKBOOK_INTRO_LIMITS,
  EXTRACT_MEMBER_LIMITS,
  EXTRACT_URL_LIMITS,
  NOURISH_SCAN_LIMITS,
  NOURISH_SCORE_LIMITS,
  countAiRequest,
  readBoundedBody
} from './rateLimits.server';

const CALLER_A = 'a'.repeat(64);
const CALLER_B = 'b'.repeat(64);

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-31T10:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('configured AI route limits', () => {
  it('defines the expected per-caller and site-wide daily limits', () => {
    expect(NOURISH_SCORE_LIMITS).toEqual({
      scope: 'nourish-score',
      siteScope: 'nourish-score-all',
      perHour: 20,
      perDay: 60,
      sitePerDay: 500
    });
    expect(NOURISH_SCAN_LIMITS).toEqual({
      scope: 'nourish-scan',
      siteScope: 'nourish-scan-all',
      perHour: 10,
      perDay: 30,
      sitePerDay: 200
    });
    expect(COOKBOOK_INTRO_LIMITS).toEqual({
      scope: 'cookbook-intro',
      siteScope: 'cookbook-intro-all',
      perHour: 10,
      perDay: 30,
      sitePerDay: 100
    });
    expect(EXTRACT_MEMBER_LIMITS).toEqual({
      scope: 'extract-member',
      siteScope: 'extract-member-all',
      perHour: 15,
      perDay: 50,
      sitePerDay: 400
    });
    expect(CHEFFY_MEMBER_LIMITS).toEqual({
      scope: 'cheffy-member',
      siteScope: 'cheffy-member-all',
      perHour: 40,
      perDay: 120,
      sitePerDay: 1000
    });
    expect(EXTRACT_URL_LIMITS).toEqual({
      scope: 'extract-url',
      siteScope: 'extract-url-all',
      perHour: 8,
      perDay: 30,
      sitePerDay: 500
    });
  });
});

describe('countAiRequest', () => {
  const smallLimits = {
    scope: 'sample-route',
    siteScope: 'sample-route-all',
    perHour: 2,
    perDay: 3,
    sitePerDay: 4
  };

  it('enforces per-caller hourly and daily caps', async () => {
    const db = createRateDatabase();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toBeNull();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toBeNull();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toEqual({
      error: 'rate_limited',
      retryAfter: 3600,
      scope: 'per-hour'
    });

    vi.setSystemTime(Date.parse('2026-12-31T11:05:00Z'));
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toBeNull();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toEqual({
      error: 'rate_limited',
      retryAfter: 86400,
      scope: 'per-day'
    });
  });

  it('counts caller before site-wide so caller refusals do not spend site-wide quota', async () => {
    const db = createRateDatabase();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toBeNull();
    expect(await countAiRequest(db, CALLER_A, smallLimits)).toBeNull();
    // Caller A is now at hourly cap; repeated calls must not advance the site-wide count.
    for (let i = 0; i < 5; i++) {
      expect(await countAiRequest(db, CALLER_A, smallLimits)).toMatchObject({
        error: 'rate_limited'
      });
    }
    // Caller B still has the remaining 2 site-wide slots available.
    expect(await countAiRequest(db, CALLER_B, smallLimits)).toBeNull();
    expect(await countAiRequest(db, CALLER_B, smallLimits)).toBeNull();
  });

  it('enforces the site-wide daily ceiling and logs without caller identity', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createRateDatabase();
    for (let i = 0; i < smallLimits.sitePerDay; i++) {
      const caller = String(i + 1).padStart(64, '0');
      expect(await countAiRequest(db, caller, smallLimits)).toBeNull();
    }
    const nextCaller = 'f'.repeat(64);
    const refused = await countAiRequest(db, nextCaller, smallLimits);
    expect(refused).toEqual({
      error: 'rate_limited',
      retryAfter: 86400,
      scope: 'per-day'
    });
    expect(warn).toHaveBeenCalledWith('[rateLimit] sitewide cap reached: sample-route-all');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(nextCaller);
  });

  it('returns unavailable when the database is missing outside local dev or throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await countAiRequest(undefined, CALLER_A, smallLimits)).toBe('unavailable');
    const broken = {
      prepare() {
        throw new Error('db offline');
      }
    };
    expect(await countAiRequest(broken, CALLER_A, smallLimits)).toBe('unavailable');
  });
});

describe('readBoundedBody', () => {
  it('reads payloads within the byte limit', async () => {
    const request = new Request('https://zap.cooking/api/test', {
      method: 'POST',
      body: JSON.stringify({ ok: true })
    });
    const result = await readBoundedBody(request, 1024);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.bytes)).toBe('{"ok":true}');
    }
  });

  it('rejects payloads whose content-length exceeds the limit', async () => {
    const request = new Request('https://zap.cooking/api/test', {
      method: 'POST',
      headers: { 'content-length': '2048' },
      body: 'small'
    });
    expect(await readBoundedBody(request, 1024)).toEqual({ ok: false, reason: 'too-large' });
  });

  it('rejects streamed bodies that exceed the limit without content-length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(600));
        controller.close();
      }
    });
    const request = new Request('https://zap.cooking/api/test', {
      method: 'POST',
      body: stream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
      duplex: 'half'
    });
    expect(await readBoundedBody(request, 1024)).toEqual({ ok: false, reason: 'too-large' });
  });
});
