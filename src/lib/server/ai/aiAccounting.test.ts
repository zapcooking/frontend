/**
 * Business accounting is untouched by the AI layer: a failed, timed-out
 * or cancelled model call never spends a Cheffy trial sample or a paid
 * (Lightning-purchased) note-review credit, and a successful one spends
 * exactly one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTrialDatabase } from '../../../test/cheffyTrialDatabase';
import { trialRemaining } from '$lib/cheffyTrial.server';
import { featureEnvKey } from './config';
import { FEATURE_CASES, MARK, memberEnv, providerFetch, type ProviderMode } from './eval/featureCases';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  hasActiveMembership: vi.fn(),
  checkMembership: vi.fn(),
  checkPerIpRateLimit: vi.fn(),
  getCreditBalance: vi.fn(),
  holdCredit: vi.fn(),
  useCredit: vi.fn(),
  releaseCredit: vi.fn()
}));
const publicEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('$env/dynamic/public', () => ({ env: publicEnv }));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({
  hasActiveMembership: mocks.hasActiveMembership,
  checkMembership: mocks.checkMembership
}));
vi.mock('$lib/ipRateLimit.server', () => ({ checkPerIpRateLimit: mocks.checkPerIpRateLimit }));
vi.mock('$lib/noteReviewCredits.server', () => ({
  getCreditBalance: mocks.getCreditBalance,
  holdCredit: mocks.holdCredit,
  useCredit: mocks.useCredit,
  releaseCredit: mocks.releaseCredit
}));

import { POST as CHAT } from '../../../routes/api/zappy/+server';
import { POST as NOTE_REVIEW } from '../../../routes/api/zappy/note-review/+server';

const fetchSpy = vi.fn();
const FAILURES: ProviderMode[] = ['upstream-500', 'image-400', 'rate-limit', 'empty', 'network', 'hang'];

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.checkPerIpRateLimit.mockReset().mockResolvedValue({ limited: false, ipHash: 'x' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function withTimeoutHandling(mode: ProviderMode, call: () => Promise<Response>) {
  if (mode !== 'hang') return call();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = call();
  // The timeout starts with the provider call, after the request is counted.
  for (let i = 0; i < 1000 && !fetchSpy.mock.calls.length; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await vi.advanceTimersByTimeAsync(1001);
  const res = await pending;
  vi.useRealTimers();
  return res;
}

describe('Cheffy trial samples (non-member text preview)', () => {
  const chatCase = FEATURE_CASES.find((c) => c.id === 'cheffy-chat')!;
  let db: ReturnType<typeof createTrialDatabase>;
  let n = 0;

  beforeEach(() => {
    db = createTrialDatabase();
    mocks.checkMembership
      .mockReset()
      .mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
  });

  const chat = (mode: ProviderMode) => {
    fetchSpy.mockImplementation(providerFetch(mode, chatCase.goodOutput));
    const request = new Request('https://zap.cooking/api/zappy', {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic', 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'chat',
        prompt: 'What can I make with beans?',
        experience: true,
        trialRequestId: `accounting-request-${n++}`
      })
    });
    const env = memberEnv({ SCHEDULER_DB: db, [featureEnvKey('cheffy-chat', 'TIMEOUT_MS')]: '1000' });
    return withTimeoutHandling(mode, async () => CHAT({ request, platform: { env } } as never));
  };

  for (const mode of FAILURES) {
    it(`${mode}: no sample spent, one provider call`, async () => {
      const res = await chat(mode);
      expect(res.status).toBe(500);
      expect(await trialRemaining(db, MARK.pubkey)).toBe(3);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  }

  it('success spends exactly one sample', async () => {
    const res = await chat('success');
    expect(res.status).toBe(200);
    expect((await res.json()).trial.remaining).toBe(2);
    expect(await trialRemaining(db, MARK.pubkey)).toBe(2);
  });

  const maxTokens = () => {
    const sent = JSON.parse(String(fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][1]?.body));
    return sent.max_completion_tokens ?? sent.max_tokens;
  };

  it('Taste Test off: a cut-off reply is shown and counted, at 700 tokens, as before', async () => {
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      publicEnv.PUBLIC_TASTE_TEST_ENABLED = value;
      db = createTrialDatabase();
      const res = await chat('cut-off');
      expect(res.status, value).toBe(200);
      expect(maxTokens(), value).toBe(700);
      expect(await trialRemaining(db, MARK.pubkey), value).toBe(2);
    }
  });

  describe('Taste Test on', () => {
    /** The provider stopped early for this reason, or gave none (undefined). */
    const chatEnding = (reason: string | null | undefined, body: Record<string, unknown> = {}) => {
      fetchSpy.mockImplementation(async () =>
        Response.json({ choices: [{ message: { content: 'Half a rec' }, finish_reason: reason }] })
      );
      const request = new Request('https://zap.cooking/api/zappy', {
        method: 'POST',
        headers: { authorization: 'Nostr synthetic', 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'chat',
          prompt: 'A long recipe',
          experience: true,
          trialRequestId: `accounting-request-${n++}`,
          ...body
        })
      });
      return CHAT({ request, platform: { env: memberEnv({ SCHEDULER_DB: db }) } } as never);
    };
    beforeEach(() => {
      publicEnv.PUBLIC_TASTE_TEST_ENABLED = 'true';
    });
    afterEach(() => {
      delete publicEnv.PUBLIC_TASTE_TEST_ENABLED;
    });

    it('free replies may be as long as members’', async () => {
      expect((await chat('success')).status).toBe(200);
      expect(maxTokens()).toBe(2048);
      expect(await trialRemaining(db, MARK.pubkey)).toBe(2);
    });

    it('cut off by our length limit: an error, none of the text, and never counted', async () => {
      for (let i = 0; i < 5; i++) {
        const res = await chatEnding('length');
        expect(res.status).toBe(500);
        expect(await res.text()).not.toContain('Half a rec');
        expect(await trialRemaining(db, MARK.pubkey)).toBe(3);
      }
    });

    it('the same message can be sent again after a cut-off', async () => {
      const body = { trialRequestId: 'accounting-same-request' };
      expect((await chatEnding('length', body)).status).toBe(500);
      expect((await chatEnding('stop', body)).status).toBe(200);
      expect(await trialRemaining(db, MARK.pubkey)).toBe(2);
    });

    it('cut off by the content filter: not shown, and given back three times a day', async () => {
      for (const left of [3, 3, 3, 2, 1, 0]) {
        expect((await chatEnding('content_filter')).status).toBe(500);
        expect(await trialRemaining(db, MARK.pubkey)).toBe(left);
      }
    });

    it('no finish reason, or one we don’t know: finished and counted', async () => {
      expect((await chatEnding(undefined)).status).toBe(200);
      expect((await chatEnding('something_new')).status).toBe(200);
      expect(await trialRemaining(db, MARK.pubkey)).toBe(1);
    });

    it('members get the same error for a cut-off reply', async () => {
      mocks.checkMembership.mockResolvedValue({ state: 'active', found: true });
      expect((await chatEnding('length')).status).toBe(500);
      expect((await chatEnding('stop')).status).toBe(200);
    });
  });

  it('a failure then a retry with a NEW request id spends one sample total', async () => {
    await chat('upstream-500');
    await chat('success');
    expect(await trialRemaining(db, MARK.pubkey)).toBe(2);
  });

  it('disabled: refused before reserving a sample', async () => {
    fetchSpy.mockImplementation(providerFetch('success', chatCase.goodOutput));
    const request = new Request('https://zap.cooking/api/zappy', {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify({ mode: 'chat', prompt: 'hi', experience: true, trialRequestId: 'accounting-disabled-1' })
    });
    const env = memberEnv({ SCHEDULER_DB: db, AI_CHEFFY_CHAT_DISABLED: 'true' });
    const res = await CHAT({ request, platform: { env } } as never);
    expect(res.status).toBe(503);
    expect(await trialRemaining(db, MARK.pubkey)).toBe(3);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Note-review paid credits (non-member, 21-sat credit)', () => {
  const noteCase = FEATURE_CASES.find((c) => c.id === 'note-review')!;

  beforeEach(() => {
    mocks.hasActiveMembership.mockReset().mockResolvedValue(false);
    mocks.getCreditBalance.mockReset().mockResolvedValueOnce(1).mockResolvedValue(0);
    mocks.holdCredit.mockReset().mockResolvedValue({ id: 'rr-1', hold: 'h' });
    mocks.useCredit.mockReset().mockResolvedValue(undefined);
    mocks.releaseCredit.mockReset().mockResolvedValue(undefined);
  });

  const review = (mode: ProviderMode, output = noteCase.goodOutput) => {
    fetchSpy.mockImplementation(providerFetch(mode, output));
    const request = new Request(noteCase.url, {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify(noteCase.body())
    });
    const env = memberEnv({ GATED_CONTENT: {}, [featureEnvKey('note-review', 'TIMEOUT_MS')]: '1000' });
    return withTimeoutHandling(mode, async () => NOTE_REVIEW({ request, platform: { env } } as never));
  };

  for (const mode of FAILURES) {
    it(`${mode}: credit not spent`, async () => {
      const res = await review(mode);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(mocks.useCredit).not.toHaveBeenCalled();
      expect(mocks.releaseCredit).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  }

  it('NOT_FOOD refusal: credit not spent', async () => {
    const res = await review('success', 'NOT_FOOD: That is a bicycle.');
    expect(res.status).toBe(422);
    expect(mocks.useCredit).not.toHaveBeenCalled();
    expect(mocks.releaseCredit).toHaveBeenCalledTimes(1);
  });

  it('success spends exactly one credit and reports the balance', async () => {
    const res = await review('success');
    expect(res.status).toBe(200);
    expect(mocks.useCredit).toHaveBeenCalledTimes(1);
    expect(mocks.releaseCredit).not.toHaveBeenCalled();
    expect((await res.json()).creditsRemaining).toBe(0);
  });

  // Today's behavior, not a goal: the client now reports it, nothing acts on it yet.
  it('cut-off draft: still spends the credit, as before', async () => {
    const res = await review('cut-off');
    expect(res.status).toBe(200);
    expect(mocks.useCredit).toHaveBeenCalledTimes(1);
    expect(mocks.releaseCredit).not.toHaveBeenCalled();
  });

  it('zero balance: 403 before any provider call', async () => {
    mocks.getCreditBalance.mockReset().mockResolvedValue(0);
    const res = await review('success');
    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ─── Client disconnect (request.signal) ───────────────────────────────

/**
 * A provider that hangs until its signal aborts, recording that it did.
 * `lateSuccess` instead ignores the abort and answers anyway — the race
 * where the completion lands after the member has gone.
 */
function signalProvider(goodOutput: string, opts: { lateSuccess?: boolean; onStart?: () => void } = {}) {
  const seen: { aborted: boolean } = { aborted: false };
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!String(input).startsWith('https://api.openai.com/')) return new Response('', { status: 404 });
    opts.onStart?.();
    if (opts.lateSuccess) {
      await Promise.resolve();
      seen.aborted = !!init?.signal?.aborted;
      return new Response(JSON.stringify({ choices: [{ message: { content: goodOutput } }] }), { status: 200 });
    }
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        seen.aborted = true;
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  };
  return { impl, seen };
}

describe('disconnect during inference', () => {
  const chatCase = FEATURE_CASES.find((c) => c.id === 'cheffy-chat')!;
  const noteCase = FEATURE_CASES.find((c) => c.id === 'note-review')!;

  function chatRequest(signal: AbortSignal, id: string) {
    return new Request('https://zap.cooking/api/zappy', {
      method: 'POST',
      signal,
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify({ mode: 'chat', prompt: 'beans?', experience: true, trialRequestId: id })
    });
  }
  function noteRequest(signal: AbortSignal) {
    return new Request(noteCase.url, {
      method: 'POST',
      signal,
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify(noteCase.body())
    });
  }

  beforeEach(() => {
    mocks.checkMembership.mockReset().mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
    mocks.hasActiveMembership.mockReset().mockResolvedValue(false);
    mocks.getCreditBalance.mockReset().mockResolvedValueOnce(1).mockResolvedValue(0);
    mocks.holdCredit.mockReset().mockResolvedValue({ id: 'rr-1', hold: 'h' });
    mocks.useCredit.mockReset().mockResolvedValue(undefined);
    mocks.releaseCredit.mockReset().mockResolvedValue(undefined);
  });

  it('Cheffy trial: cancel mid-inference aborts the provider and releases the reservation', async () => {
    const db = createTrialDatabase();
    const controller = new AbortController();
    const { impl, seen } = signalProvider(chatCase.goodOutput, { onStart: () => queueMicrotask(() => controller.abort()) });
    fetchSpy.mockImplementation(impl);
    const res = await CHAT({
      request: chatRequest(controller.signal, 'disconnect-chat-0001'),
      platform: { env: memberEnv({ SCHEDULER_DB: db }) }
    } as never);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen.aborted).toBe(true);
    expect(await trialRemaining(db, MARK.pubkey)).toBe(3);
  });

  it('Cheffy trial: a completion that lands after the cancel spends nothing', async () => {
    const db = createTrialDatabase();
    const controller = new AbortController();
    const { impl, seen } = signalProvider(chatCase.goodOutput, {
      lateSuccess: true,
      onStart: () => controller.abort()
    });
    fetchSpy.mockImplementation(impl);
    const res = await CHAT({
      request: chatRequest(controller.signal, 'disconnect-chat-0002'),
      platform: { env: memberEnv({ SCHEDULER_DB: db }) }
    } as never);
    expect(seen.aborted).toBe(true); // provider answered anyway
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await trialRemaining(db, MARK.pubkey)).toBe(3);
    // The id is released, so the member can resend it.
    const again = await CHAT({
      request: chatRequest(new AbortController().signal, 'disconnect-chat-0002'),
      platform: { env: memberEnv({ SCHEDULER_DB: db }) }
    } as never);
    expect(again.status).toBe(200);
    expect(await trialRemaining(db, MARK.pubkey)).toBe(2);
  });

  it('note review: cancel mid-inference aborts the provider and spends no credit', async () => {
    const controller = new AbortController();
    const { impl, seen } = signalProvider(noteCase.goodOutput, { onStart: () => queueMicrotask(() => controller.abort()) });
    fetchSpy.mockImplementation(impl);
    const res = await NOTE_REVIEW({
      request: noteRequest(controller.signal),
      platform: { env: memberEnv({ GATED_CONTENT: {} }) }
    } as never);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen.aborted).toBe(true);
    expect(mocks.useCredit).not.toHaveBeenCalled();
    expect(mocks.releaseCredit).toHaveBeenCalledTimes(1);
  });

  it('note review: keeps the request going until the credit is given back', async () => {
    const controller = new AbortController();
    const { impl } = signalProvider(noteCase.goodOutput, { onStart: () => queueMicrotask(() => controller.abort()) });
    fetchSpy.mockImplementation(impl);
    const kept: Promise<unknown>[] = [];
    const work = NOTE_REVIEW({
      request: noteRequest(controller.signal),
      platform: { env: memberEnv({ GATED_CONTENT: {} }), ctx: { waitUntil: (p: Promise<unknown>) => void kept.push(p) } }
    } as never);
    expect(kept).toHaveLength(1);
    await kept[0];
    expect(mocks.releaseCredit).toHaveBeenCalledTimes(1);
    await work;
  });

  it('note review: a draft that lands after the cancel is not charged', async () => {
    const controller = new AbortController();
    const { impl, seen } = signalProvider(noteCase.goodOutput, { lateSuccess: true, onStart: () => controller.abort() });
    fetchSpy.mockImplementation(impl);
    const res = await NOTE_REVIEW({
      request: noteRequest(controller.signal),
      platform: { env: memberEnv({ GATED_CONTENT: {} }) }
    } as never);
    expect(seen.aborted).toBe(true);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mocks.useCredit).not.toHaveBeenCalled();
    expect(mocks.releaseCredit).toHaveBeenCalledTimes(1);
  });

  it('note review: an uncancelled request still pays exactly once (signal wiring is inert)', async () => {
    fetchSpy.mockImplementation(providerFetch('success', noteCase.goodOutput));
    const res = await NOTE_REVIEW({
      request: noteRequest(new AbortController().signal),
      platform: { env: memberEnv({ GATED_CONTENT: {} }) }
    } as never);
    expect(res.status).toBe(200);
    expect(mocks.useCredit).toHaveBeenCalledTimes(1);
    expect(mocks.releaseCredit).not.toHaveBeenCalled();
  });
});
