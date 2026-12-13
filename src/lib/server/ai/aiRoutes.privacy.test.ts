/**
 * Cross-route regression suite for the AI migration.
 *
 * Drives every AI route handler for real (prompt building, parsing,
 * response mapping), with only auth, membership, rate limiting and the
 * provider mocked. For each route, across success and every provider
 * failure mode, it checks:
 *
 *   - PRIVACY: no synthetic marker (prompt, pantry, dietary exclusion,
 *     image bytes, image URL, provider credential, pubkey, model output,
 *     provider error text) appears in ANY console output, serialized the
 *     way a Workers log would (util.inspect, stacks included).
 *   - The client never sees the provider's raw error text.
 *   - Exactly one provider request per user request (no retries), with
 *     the meal-plan schema→json_object fallback as the single,
 *     documented exception.
 *   - Disabled features and missing credentials answer before any
 *     provider call; unauthenticated and non-member callers never reach
 *     the provider.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import {
  ALL_MARKERS,
  FAILURE_MODES,
  FEATURE_CASES,
  MARK,
  makeEvent,
  memberEnv,
  providerFetch,
  type FeatureCase,
  type ProviderMode
} from './eval/featureCases';
import { featureEnvKey } from './config';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  hasActiveMembership: vi.fn(),
  checkMembership: vi.fn(),
  checkPerIpRateLimit: vi.fn()
}));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({
  hasActiveMembership: mocks.hasActiveMembership,
  checkMembership: mocks.checkMembership
}));
vi.mock('$lib/ipRateLimit.server', () => ({ checkPerIpRateLimit: mocks.checkPerIpRateLimit }));

let logs: string[] = [];
const fetchSpy = vi.fn();

function captureConsole() {
  logs = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' '));
    });
  }
}

function providerCalls(): number {
  return fetchSpy.mock.calls.filter((c: unknown[]) =>
    String(c[0]).startsWith('https://api.openai.com/')
  ).length;
}

beforeEach(() => {
  captureConsole();
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.checkPerIpRateLimit
    .mockReset()
    .mockResolvedValue({ limited: false, ipHash: '0123456789abcdef' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function run(c: FeatureCase, mode: ProviderMode, env = memberEnv()) {
  fetchSpy.mockImplementation(providerFetch(mode, c.goodOutput));
  const { POST } = await c.load();
  if (mode === 'hang') {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = POST(makeEvent(c, { ...env, [featureEnvKey(c.feature, 'TIMEOUT_MS')]: '1000' }));
    await vi.advanceTimersByTimeAsync(1001);
    const res = await pending;
    vi.useRealTimers();
    return { res, text: await res.text() };
  }
  const res = await POST(makeEvent(c, env));
  return { res, text: await res.text() };
}

function expectNoMarkersLogged() {
  const all = logs.join('\n');
  for (const marker of ALL_MARKERS) {
    if (all.includes(marker)) {
      throw new Error(`privacy marker "${marker}" reached the logs:\n${all}`);
    }
  }
}

for (const c of FEATURE_CASES) describe(c.id, () => {
  it('success: route answers with its success shape, one provider call, nothing private logged', async () => {
    const { res, text } = await run(c, 'success');
    const data = JSON.parse(text);
    expect(c.isSuccess(res.status, data)).toBe(true);
    if (c.validate) expect(c.validate(data)).toBe(true);
    expect(providerCalls()).toBe(1);
    expectNoMarkersLogged();
    // The privacy-safe operational line is there.
    expect(logs.some((l) => l.startsWith(`[ai] `) && l.includes(`feature=${c.feature}`) && l.includes('outcome=ok'))).toBe(true);
  });

  if (!c.structured) {
    it('non-JSON text is a valid answer for a free-text feature', async () => {
      const { res, text } = await run(c, 'malformed');
      expect(c.isSuccess(res.status, JSON.parse(text))).toBe(true);
      expect(providerCalls()).toBe(1);
      expectNoMarkersLogged();
    });
  }

  for (const mode of FAILURE_MODES.filter((m) => c.structured || m !== 'malformed')) {
    it(`${mode}: fails safely, no retry, no private data in logs or response`, async () => {
      const { res, text } = await run(c, mode);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(c.isSuccess(res.status, JSON.parse(text))).toBe(false);
      expect(providerCalls()).toBe(1);
      expectNoMarkersLogged();
      expect(text).not.toContain(MARK.upstream);
      expect(text).not.toContain(MARK.key);
    });
  }

  it('disabled: 503 before any provider call', async () => {
    const { res } = await run(c, 'success', memberEnv({ [featureEnvKey(c.feature, 'DISABLED')]: 'true' }));
    expect(res.status).toBe(503);
    expect(providerCalls()).toBe(0);
  });

  it('missing credential: 500 before any provider call', async () => {
    const env = memberEnv();
    delete env.OPENAI_API_KEY;
    const { res } = await run(c, 'success', env);
    expect(res.status).toBe(500);
    expect(providerCalls()).toBe(0);
  });

  if (c.nip98) {
    it('unauthenticated: 401, provider never called', async () => {
      mocks.verifyNip98.mockResolvedValue({ ok: false, reason: 'invalid-signature' });
      const { res } = await run(c, 'success');
      expect(res.status).toBe(401);
      expect(providerCalls()).toBe(0);
    });

    it('non-member: refused, provider never called', async () => {
      mocks.hasActiveMembership.mockResolvedValue(false);
      mocks.checkMembership.mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
      const { res } = await run(c, 'success');
      expect(res.status).toBe(403);
      expect(providerCalls()).toBe(0);
    });
  }
});

describe('meal-plan json_schema fallback (the one deliberate second call)', () => {
  const mealPlan = FEATURE_CASES.find((c) => c.id === 'meal-plan')!;

  it('retries once with json_object only when the schema itself is rejected', async () => {
    let n = 0;
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return providerFetch(n === 1 ? 'schema-400' : 'success', mealPlan.goodOutput)(input, init);
    });
    const { POST } = await mealPlan.load();
    const res = await POST(makeEvent(mealPlan, memberEnv()));
    expect(res.status).toBe(200);
    expect(providerCalls()).toBe(2);
    const second = JSON.parse(String((fetchSpy.mock.calls[1][1] as RequestInit).body));
    expect(second.response_format).toEqual({ type: 'json_object' });
    expectNoMarkersLogged();
  });

  it('does NOT retry after a 5xx, rate limit, network error or timeout', async () => {
    for (const mode of ['upstream-500', 'rate-limit', 'network'] as const) {
      fetchSpy.mockReset();
      const { res } = await run(mealPlan, mode);
      expect(res.status).toBe(500);
      expect(providerCalls()).toBe(1);
    }
  });
});
