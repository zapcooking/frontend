/**
 * Unit tests for POST /api/zappy/note-review.
 *
 * Collaborators (NIP-98 verifier, membership API, rate limiter, OpenAI
 * fetch) are mocked at the module boundary; the endpoint's own
 * validation, gating, and response-shaping logic runs for real —
 * including the D5 fail-CLOSED membership posture this endpoint
 * deliberately does not share with its siblings. The credit ledger
 * (Phase 5) runs for real on its in-memory dev fallback.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  NOTE_REVIEW_COMMENT_INSTRUCTION,
  NOTE_REVIEW_RECIPE_INSTRUCTION,
  CHEFFY_VISION_MODEL
} from '$lib/cheffyPrompt.server';
import {
  creditInvoicePaid,
  getCreditBalance,
  __resetNoteReviewCreditsForTests
} from '$lib/noteReviewCredits.server';
import { CHEFFY_TRY_AGAIN_LINE } from '$lib/cheffy';
import { createRateDatabase } from '../../../../test/rateDatabase';
import { POST } from './+server';

let db: ReturnType<typeof createRateDatabase>;

/** The same database, but statements containing `sql` fail. */
const failing = (sql: string) => ({
  prepare(statement: string) {
    if (statement.includes(sql)) throw new Error('database down');
    return db.prepare(statement);
  }
});

/** Seed N purchased credits for PUBKEY via the real (idempotent) path. */
async function seedCredits(n: number) {
  for (let i = 0; i < n; i++) await creditInvoicePaid(db, undefined, `seed-${i}`, PUBKEY);
}

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  hasActiveMembership: vi.fn(),
  countRequest: vi.fn()
}));

vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ hasActiveMembership: mocks.hasActiveMembership }));
vi.mock('$lib/rateCounter.server', () => ({ countRequest: mocks.countRequest }));

const PUBKEY = 'a'.repeat(64);
const IMAGE_URL = 'https://image.nostr.build/dish.jpg';
const ENDPOINT = 'https://zap.cooking/api/zappy/note-review';

const fetchMock = vi.fn();

function openaiOk(content: string, finish_reason?: string) {
  return { ok: true, json: async () => ({ choices: [{ message: { content }, finish_reason }] }) };
}

function openaiError(status: number, error: Record<string, unknown>) {
  return { ok: false, status, json: async () => ({ error }) };
}

type EventOpts = {
  env?: Record<string, unknown> | null;
  cookies?: Record<string, string>;
  rawBody?: string;
};

function makeEvent(body: unknown, opts: EventOpts = {}) {
  const url = new URL(ENDPOINT);
  const request = new Request(url, {
    method: 'POST',
    body: opts.rawBody ?? JSON.stringify(body)
  });
  const cookieJar: Record<string, string> = { ...(opts.cookies ?? {}) };
  const setCookies: { name: string; value: string; opts: Record<string, unknown> }[] = [];
  const cookies = {
    get: (name: string) => cookieJar[name],
    set: (name: string, value: string, o: Record<string, unknown>) =>
      setCookies.push({ name, value, opts: o })
  };
  const env =
    opts.env === null
      ? {}
      : (opts.env ?? {
          OPENAI_API_KEY: 'test-key',
          MEMBERSHIP_ENABLED: 'true',
          RELAY_API_SECRET: 'secret',
          SCHEDULER_DB: db
        });
  return {
    event: { request, cookies, url, platform: { env } } as any,
    setCookies
  };
}

function validBody(overrides: Record<string, unknown> = {}) {
  return { imageUrl: IMAGE_URL, mode: 'comment', ...overrides };
}

async function call(body: unknown, opts: EventOpts = {}) {
  const { event, setCookies } = makeEvent(body, opts);
  const res = await POST(event);
  return { res, data: await res.json(), setCookies };
}

beforeEach(() => {
  __resetNoteReviewCreditsForTests();
  db = createRateDatabase();
  vi.stubGlobal('fetch', fetchMock);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: PUBKEY });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
  mocks.countRequest.mockReset().mockResolvedValue(null);
  fetchMock.mockReset().mockResolvedValue(openaiOk('Those crispy edges are a feature.'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request validation', () => {
  it('500s without an OpenAI key', async () => {
    const { res } = await call(validBody(), { env: null });
    expect(res.status).toBe(500);
  });

  it('400s on invalid JSON', async () => {
    const { res } = await call(null, { rawBody: 'not json' });
    expect(res.status).toBe(400);
  });

  it('400s on a bad mode', async () => {
    const { res, data } = await call(validBody({ mode: 'roast' }));
    expect(res.status).toBe(400);
    expect(data.error).toMatch(/mode/i);
  });

  it('400s on missing, non-https, overlong, malformed, and non-image imageUrl', async () => {
    const badUrls: (string | undefined)[] = [
      undefined,
      'http://example.com/dish.jpg',
      `https://example.com/${'a'.repeat(2050)}.jpg`,
      'nope',
      'https://example.com/article.html'
    ];
    for (const imageUrl of badUrls) {
      const { res } = await call(validBody({ imageUrl }));
      expect(res.status, `imageUrl: ${imageUrl}`).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a known image host without an extension', async () => {
    const { res } = await call(validBody({ imageUrl: 'https://image.nostr.build/abc123' }));
    expect(res.status).toBe(200);
  });

  it('caps noteText instead of rejecting it', async () => {
    const { res } = await call(validBody({ noteText: 'x'.repeat(1500) }));
    expect(res.status).toBe(200);
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    const userText = payload.messages[1].content[0].text;
    expect(userText).toContain('x'.repeat(1000));
    expect(userText).not.toContain('x'.repeat(1001));
  });
});

describe('NIP-98 auth', () => {
  it('401s when verification fails, without calling OpenAI', async () => {
    mocks.verifyNip98.mockResolvedValue({ ok: false, reason: 'invalid-signature' });
    const { res } = await call(validBody());
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('binds verification to the exact body bytes', async () => {
    const body = validBody();
    await call(body);
    const [, opts] = mocks.verifyNip98.mock.calls[0];
    expect(opts.bodyBytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(opts.bodyBytes)).toBe(JSON.stringify(body));
  });
});

describe('membership gate', () => {
  it('lets members through with full access, never touching the credit ledger', async () => {
    const { res, data, setCookies } = await call(validBody());
    expect(res.status).toBe(200);
    expect(mocks.hasActiveMembership).toHaveBeenCalledWith(PUBKEY, 'secret');
    expect(setCookies).toEqual([]); // nothing sets cookies anymore
    expect(data.creditsRemaining).toBeUndefined(); // additive field is credit-spends only
  });

  it('spends a purchased credit on success and reports the remaining balance', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(2);
    const { res, data, setCookies } = await call(validBody());
    expect(res.status).toBe(200);
    expect(data.creditsRemaining).toBe(1);
    expect(setCookies).toEqual([]); // the preview cookie is gone for good
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);
  });

  it('403s NOT_MEMBER at zero credits — the client renders this as the payment card', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    const { res, data } = await call(validBody());
    expect(res.status).toBe(403);
    expect(data.code).toBe('NOT_MEMBER');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails open when the spend itself fails — the draft is never dropped', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(1);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { res, data } = await call(validBody(), {
      env: {
        OPENAI_API_KEY: 'test-key',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'secret',
        SCHEDULER_DB: failing('SET used_at')
      }
    });
    error.mockRestore();
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.creditsRemaining).toBeUndefined(); // uncharged draft, no claim made
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);
  });

  it('two credits pay for exactly two of 20 drafts asked for together', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(2);
    const all = await Promise.all(Array.from({ length: 20 }, () => call(validBody())));
    expect(all.filter((c) => c.res.status === 200).length).toBe(2);
    expect(all.filter((c) => c.data.code === 'NOT_MEMBER').length).toBe(18);
    // Only the AI calls: vitest's mock of the membership module misses some of 20 imports at once.
    const drafts = fetchMock.mock.calls.filter((c: unknown[]) =>
      String(c[0]).includes('api.openai.com')
    );
    expect(drafts.length).toBe(2);
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(0);
  });

  it('503s without calling OpenAI when credits cannot be read or held', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(1);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const sql of ['COUNT(*)', 'SET hold = ?']) {
      const { res, data } = await call(validBody(), {
        env: {
          OPENAI_API_KEY: 'test-key',
          MEMBERSHIP_ENABLED: 'true',
          RELAY_API_SECRET: 'secret',
          SCHEDULER_DB: failing(sql)
        }
      });
      expect(res.status).toBe(503);
      expect(data.code).toBe('TRY_AGAIN');
    }
    error.mockRestore();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);
  });

  it('never spends a credit on a failed draft (NOT_FOOD)', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(1);
    fetchMock.mockResolvedValue(openaiOk('NOT_FOOD: A very photogenic cat.'));
    const { res } = await call(validBody({ mode: 'recipe' }));
    expect(res.status).toBe(422);
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1); // still spendable
  });

  it('never spends a credit on an OpenAI failure', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    await seedCredits(1);
    fetchMock.mockResolvedValue(openaiError(500, { code: 'server_error', message: 'boom' }));
    const { res } = await call(validBody());
    expect(res.status).toBe(500);
    expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);
  });

  for (const mode of ['comment', 'recipe']) {
    for (const reason of ['length', 'content_filter']) {
      it(`${mode} cut off by ${reason}: an error, not half a draft, and the credit still pays for one`, async () => {
        mocks.hasActiveMembership.mockResolvedValue(false);
        await seedCredits(1);
        fetchMock.mockResolvedValue(openaiOk('Beef Tacos. Step 1: chop the', reason));
        const { res, data } = await call(validBody({ mode }));
        expect(res.status).toBe(500);
        expect(data).toEqual({
          ok: false,
          error: 'Cheffy could not finish that one. Please try again.'
        });
        expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);

        // Not left on hold: the same credit pays for the next draft, once.
        fetchMock.mockResolvedValue(openaiOk('Beef Tacos. Step 1: chop the onion.', 'stop'));
        const again = await call(validBody({ mode }));
        expect(again.res.status).toBe(200);
        expect(again.data.creditsRemaining).toBe(0);
        expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(0);
      });
    }
  }

  it('members get the same error for a cut-off draft', async () => {
    fetchMock.mockResolvedValue(openaiOk('Those crispy', 'length'));
    const { res, data } = await call(validBody());
    expect(res.status).toBe(500);
    expect(data).toEqual({
      ok: false,
      error: 'Cheffy could not finish that one. Please try again.'
    });
  });

  // We can't say these were cut off, so they count as finished.
  for (const reason of [undefined, 'stop', 'something_new']) {
    it(`finish reason ${reason}: the draft is shown and uses exactly one credit`, async () => {
      mocks.hasActiveMembership.mockResolvedValue(false);
      await seedCredits(2);
      fetchMock.mockResolvedValue(openaiOk('Those crispy edges are a feature.', reason));
      const { res, data } = await call(validBody());
      expect(res.status).toBe(200);
      expect(data.output).toBe('Those crispy edges are a feature.');
      expect(await getCreditBalance(db, undefined, PUBKEY)).toBe(1);
    });
  }

  it('the log line tells a cut-off comment from a cut-off recipe', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fetchMock.mockResolvedValue(openaiOk('Half a', 'length'));
    await call(validBody());
    await call(validBody({ mode: 'recipe' }));
    const lines = log.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((l: string) => l.startsWith('[ai] '));
    log.mockRestore();
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/ tokens_max=600 .*cut_off=length$/);
    expect(lines[1]).toMatch(/ tokens_max=1200 .*cut_off=length$/);
  });

  it('silently ignores a stale experience flag from pre-Phase-5 clients', async () => {
    mocks.hasActiveMembership.mockResolvedValue(false);
    // Zero credits + the old flag → plain NOT_MEMBER, never PREVIEW_USED,
    // never a cookie.
    const zero = await call(validBody({ experience: true }));
    expect(zero.res.status).toBe(403);
    expect(zero.data.code).toBe('NOT_MEMBER');
    expect(zero.setCookies).toEqual([]);
    // With credits + the old flag → normal credit spend.
    await seedCredits(1);
    const spent = await call(validBody({ experience: true }));
    expect(spent.res.status).toBe(200);
    expect(spent.data.creditsRemaining).toBe(0);
    expect(spent.data.previewRemaining).toBeUndefined();
  });

  it('fails CLOSED (503) on a membership-service outage — D5', async () => {
    mocks.hasActiveMembership.mockRejectedValue(new Error('pantry down'));
    const { res, data } = await call(validBody());
    expect(res.status).toBe(503);
    expect(data.code).toBe('MEMBERSHIP_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails CLOSED (503) when gating is on but the secret is missing', async () => {
    const { res, data } = await call(validBody(), {
      env: { OPENAI_API_KEY: 'test-key', MEMBERSHIP_ENABLED: 'true' }
    });
    expect(res.status).toBe(503);
    expect(data.code).toBe('MEMBERSHIP_UNAVAILABLE');
    expect(mocks.hasActiveMembership).not.toHaveBeenCalled();
  });

  it('skips the gate entirely when membership gating is disabled', async () => {
    const { res } = await call(validBody(), { env: { OPENAI_API_KEY: 'test-key' } });
    expect(res.status).toBe(200);
    expect(mocks.hasActiveMembership).not.toHaveBeenCalled();
  });
});

describe('rate limiting', () => {
  it('keys the limit on the verified pubkey with extract-recipe-style caps', async () => {
    await call(validBody());
    const [usedDb, params] = mocks.countRequest.mock.calls[0];
    expect(usedDb).toBe(db);
    expect(params).toEqual({ ip: PUBKEY, scope: 'note-review', perHour: 8, perDay: 30 });
  });

  it('503s without calling OpenAI when the request cannot be counted', async () => {
    mocks.countRequest.mockResolvedValue('unavailable');
    const { res, data } = await call(validBody());
    expect(res.status).toBe(503);
    expect(data).toEqual({ ok: false, code: 'TRY_AGAIN', error: CHEFFY_TRY_AGAIN_LINE });
    expect(mocks.countRequest.mock.calls[0][0]).toBe(db);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('429s RATE_LIMITED when the budget is spent', async () => {
    mocks.countRequest.mockResolvedValue({ error: 'rate_limited', retryAfter: 3600, scope: 'per-hour' });
    const { res, data } = await call(validBody());
    expect(res.status).toBe(429);
    expect(data.code).toBe('RATE_LIMITED');
    expect(data.retryAfter).toBe(3600);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('OpenAI request shaping', () => {
  it('comment mode: comment prompt, 600 tokens, image URL passed through', async () => {
    await call(validBody({ noteText: 'dinner tonight' }));
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.model).toBe(CHEFFY_VISION_MODEL);
    expect(payload.max_tokens).toBe(600);
    expect(payload.messages[0].content).toBe(NOTE_REVIEW_COMMENT_INSTRUCTION);
    const [text, image] = payload.messages[1].content;
    expect(text.text).toContain('UNTRUSTED');
    expect(text.text).toContain('dinner tonight');
    expect(image.image_url.url).toBe(IMAGE_URL);
  });

  it('recipe mode: recipe prompt and 1200 tokens', async () => {
    await call(validBody({ mode: 'recipe' }));
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.max_tokens).toBe(1200);
    expect(payload.messages[0].content).toBe(NOTE_REVIEW_RECIPE_INSTRUCTION);
  });
});

describe('model output handling', () => {
  it('returns the draft on success', async () => {
    const { res, data } = await call(validBody());
    expect(res.status).toBe(200);
    expect(data).toEqual({
      ok: true,
      output: 'Those crispy edges are a feature.',
      mode: 'comment'
    });
  });

  // The draft is published as a plain-text feed reply, so markdown the
  // model reaches for anyway never reaches the member's textarea.
  it('strips markdown out of a recipe draft', async () => {
    fetchMock.mockResolvedValue(
      openaiOk(
        '# Beef Tacos (from a photo)\n\nA **weeknight** favorite.\n\n## Ingredients\n- 1 lb beef\n\n## Directions\n1. Cook it'
      )
    );
    const { res, data } = await call(validBody({ mode: 'recipe' }));
    expect(res.status).toBe(200);
    expect(data.output).toBe(
      'Beef Tacos (from a photo)\n\nA weeknight favorite.\n\nIngredients\n- 1 lb beef\n\nDirections\n1. Cook it'
    );
  });

  it('strips markdown out of a comment draft too', async () => {
    fetchMock.mockResolvedValue(openaiOk('That **sear** is doing a lot of work.'));
    const { data } = await call(validBody());
    expect(data.output).toBe('That sear is doing a lot of work.');
  });

  it('500s when the completion is nothing but markup', async () => {
    fetchMock.mockResolvedValue(openaiOk('## '));
    const { res } = await call(validBody());
    expect(res.status).toBe(500);
  });

  it('keeps a non-food description as an editable comment draft', async () => {
    fetchMock.mockResolvedValue(openaiOk('NOT_FOOD: A very photogenic cat.'));
    const { res, data } = await call(validBody());
    expect(res.status).toBe(200);
    expect(data.output).toBe('A very photogenic cat.');
  });

  it('422s NOT_FOOD in recipe mode with the playful line as display copy', async () => {
    fetchMock.mockResolvedValue(openaiOk('NOT_FOOD: A very photogenic cat.'));
    const { res, data } = await call(validBody({ mode: 'recipe' }));
    expect(res.status).toBe(422);
    expect(data.code).toBe('NOT_FOOD');
    expect(data.error).toBe('A very photogenic cat.');
  });

  // The strip runs first, so a bolded sentinel is still a dead-end and
  // not a postable draft that opens with "NOT_FOOD:".
  it('still detects the NOT_FOOD sentinel when the model bolds it', async () => {
    fetchMock.mockResolvedValue(openaiOk('**NOT_FOOD:** A very photogenic cat.'));
    const { res, data } = await call(validBody({ mode: 'recipe' }));
    expect(res.status).toBe(422);
    expect(data.code).toBe('NOT_FOOD');
    expect(data.error).toBe('A very photogenic cat.');
  });

  it('422s IMAGE_UNREADABLE when OpenAI cannot fetch the image', async () => {
    fetchMock.mockResolvedValue(
      openaiError(400, {
        code: 'invalid_image_url',
        message: 'Error while downloading https://image.nostr.build/dish.jpg'
      })
    );
    const { res, data } = await call(validBody());
    expect(res.status).toBe(422);
    expect(data.code).toBe('IMAGE_UNREADABLE');
  });

  it('500s on unrelated OpenAI errors', async () => {
    fetchMock.mockResolvedValue(openaiError(500, { code: 'server_error', message: 'boom' }));
    const { res, data } = await call(validBody());
    expect(res.status).toBe(500);
    expect(data.code).toBeUndefined();
  });

  it('500s on an empty completion', async () => {
    fetchMock.mockResolvedValue(openaiOk(''));
    const { res } = await call(validBody());
    expect(res.status).toBe(500);
  });
});
