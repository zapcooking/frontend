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
  spendCredit: vi.fn()
}));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({
  hasActiveMembership: mocks.hasActiveMembership,
  checkMembership: mocks.checkMembership
}));
vi.mock('$lib/ipRateLimit.server', () => ({ checkPerIpRateLimit: mocks.checkPerIpRateLimit }));
vi.mock('$lib/noteReviewCredits.server', () => ({
  getCreditBalance: mocks.getCreditBalance,
  spendCredit: mocks.spendCredit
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
    mocks.getCreditBalance.mockReset().mockResolvedValue(1);
    mocks.spendCredit.mockReset().mockResolvedValue(0);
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
      expect(mocks.spendCredit).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  }

  it('NOT_FOOD refusal: credit not spent', async () => {
    const res = await review('success', 'NOT_FOOD: That is a bicycle.');
    expect(res.status).toBe(422);
    expect(mocks.spendCredit).not.toHaveBeenCalled();
  });

  it('success spends exactly one credit and reports the balance', async () => {
    const res = await review('success');
    expect(res.status).toBe(200);
    expect(mocks.spendCredit).toHaveBeenCalledTimes(1);
    expect((await res.json()).creditsRemaining).toBe(0);
  });

  it('zero balance: 403 before any provider call', async () => {
    mocks.getCreditBalance.mockResolvedValue(0);
    const res = await review('success');
    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
