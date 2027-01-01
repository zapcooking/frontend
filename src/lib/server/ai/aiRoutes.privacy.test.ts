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
  RECIPE_FETCH_RELAYS,
  STORED_SCORE_RELAYS
} from '../../nourish/nourishRecipe.server';
import {
  ALL_MARKERS,
  FAILURE_MODES,
  FEATURE_CASES,
  MARK,
  cutInHalf,
  makeEvent,
  memberEnv,
  providerFetch,
  type FeatureCase,
  type ProviderMode
} from './eval/featureCases';
import { createRateDatabase } from '../../../test/rateDatabase';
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
  vi.stubGlobal('WebSocket', FakeRelaySocket);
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

  // What each route does today with a cut-off reply. A change here is a
  // change to what people see (or pay for), so it should be deliberate.
  it(`cut off half way: ${c.whenCutOff}, marked in the log, one provider call`, async () => {
    const { res, text } = await run(c, 'cut-off');
    const data = JSON.parse(text);
    expect(c.isSuccess(res.status, data)).toBe(c.whenCutOff !== 'refused');
    if (c.whenCutOff === 'none-found') expect(data.ingredients).toEqual([]);
    if (c.whenCutOff === 'shown') {
      expect(data.output ?? data.introduction).toBe(cutInHalf(c.goodOutput));
    }
    expect(providerCalls()).toBe(1);
    expect(logs.filter((l) => l.startsWith('[ai] ') && l.includes('cut_off=length')).length).toBeGreaterThan(0);
    expectNoMarkersLogged();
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

  it('malformed disable switch: fails closed (500, config error) before any provider call', async () => {
    const { res } = await run(c, 'success', memberEnv({ [featureEnvKey(c.feature, 'DISABLED')]: 'yes' }));
    expect(res.status).toBe(500);
    expect(providerCalls()).toBe(0);
    expect(logs.some((l) => l.includes(`key=${featureEnvKey(c.feature, 'DISABLED')}`))).toBe(true);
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
      const { res } = await run(c, 'success', memberEnv({ SCHEDULER_DB: createRateDatabase() }));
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

  it('does NOT retry after any other failure: model, context length, temperature, 5xx, rate limit, network, timeout', async () => {
    const modes: ProviderMode[] = [
      'model-400',
      'context-400',
      'temperature-400',
      'upstream-500',
      'rate-limit',
      'network',
      'hang'
    ];
    for (const mode of modes) {
      fetchSpy.mockReset();
      const { res } = await run(mealPlan, mode);
      expect(res.status).toBe(500);
      expect(providerCalls()).toBe(1);
    }
    expectNoMarkersLogged();
  });

  it('the retry shares the first attempt\'s deadline (no fresh budget)', async () => {
    // Date too: the shared deadline is computed from Date.now().
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let n = 0;
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      n++;
      if (n === 1) {
        // The schema rejection arrives after 1.5s of a 2s budget...
        await new Promise((r) => setTimeout(r, 1500));
        return providerFetch('schema-400', mealPlan.goodOutput)(input, init);
      }
      // ...and the retry hangs: it must be cut off at the ORIGINAL 2s.
      return providerFetch('hang', mealPlan.goodOutput)(input, init);
    });
    const { POST } = await mealPlan.load();
    let settled = false;
    const pending = Promise.resolve(
      POST(makeEvent(mealPlan, memberEnv({ AI_MEAL_PLAN_TIMEOUT_MS: '2000' })))
    ).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(providerCalls()).toBe(2);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const res = await pending;
    expect(res.status).toBe(500);
    expect(logs.some((l) => l.includes('feature=meal-plan') && l.includes('outcome=timeout'))).toBe(true);
  });

  it('skips the retry when the budget is already spent', async () => {
    // Date too: the shared deadline is computed from Date.now().
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      // A slow provider that ignores its abort signal and would only
      // deliver the schema rejection at 1.5s, past the 1s budget.
      await new Promise((r) => setTimeout(r, 1500));
      return providerFetch('schema-400', mealPlan.goodOutput)(input, init);
    });
    const { POST } = await mealPlan.load();
    const pending = Promise.resolve(POST(makeEvent(mealPlan, memberEnv({ AI_MEAL_PLAN_TIMEOUT_MS: '1000' }))));
    await vi.advanceTimersByTimeAsync(2000);
    const res = await pending;
    expect(res.status).toBe(500);
    expect(providerCalls()).toBe(1);
  });

  it('skips the retry when the request was cancelled', async () => {
    const controller = new AbortController();
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The client disconnects while the (rejecting) first call is in flight.
      controller.abort();
      return providerFetch('schema-400', mealPlan.goodOutput)(input, init);
    });
    const { POST } = await mealPlan.load();
    const event = makeEvent(mealPlan, memberEnv());
    const request = new Request(event.request, { signal: controller.signal });
    const res = await POST({ ...event, request });
    expect(res.status).toBe(500);
    expect(providerCalls()).toBe(1);
  });
});

// ─── Logging paths beyond the model call ──────────────────────────────

/** A relay that answers REQ with EOSE and accepts every EVENT (and AUTH) with OK — no network. */
class FakeRelaySocket {
  static readonly OPEN = 1;
  static urls: string[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(url: string) {
    FakeRelaySocket.urls.push(url);
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    const [type, payload] = JSON.parse(raw);
    if (type === 'REQ') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', payload]) }));
    } else if (type === 'EVENT' || type === 'AUTH') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['OK', payload.id, true, '']) }));
    }
  }
  close() {}
}

describe('recipe import: failed URL fetches log no hostname, URL or exception text', () => {
  const publicCase = FEATURE_CASES.find((c) => c.id === 'recipe-extract (url, public)')!;
  const failures: [string, () => Response | Promise<Response>][] = [
    ['upstream 403', () => new Response(`blocked ${MARK.upstream}`, { status: 403 })],
    ['upstream 404', () => new Response('', { status: 404 })],
    [
      'network failure',
      () => {
        throw new TypeError(`getaddrinfo ENOTFOUND ${MARK.host}`);
      }
    ]
  ];
  for (const [label, page] of failures) {
    it(label, async () => {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('https://api.openai.com/')) throw new Error('unreachable');
        return page();
      });
      const { POST } = await publicCase.load();
      const event = makeEvent(publicCase, memberEnv());
      const request = new Request(event.request.url, {
        method: 'POST',
        body: JSON.stringify({ url: `https://${MARK.host}/${MARK.url}?token=${MARK.prompt}` })
      });
      const res = await POST({ ...event, request });
      // Mobile contract: URL-fetch failures stay 400 with a code.
      expect(res.status).toBe(400);
      expect(typeof (await res.json()).code).toBe('string');
      expect(providerCalls()).toBe(0);
      expectNoMarkersLogged();
      const line = logs.find((l) => l.includes('[parseRecipe] URL fetch failed'));
      expect(line).toBeDefined();
      if (label.startsWith('upstream')) expect(line).toContain('upstreamStatus');
    });
  }
});

describe('Nourish publishing: the real publisher, mocked relay I/O', () => {
  const scoreCase = FEATURE_CASES.find((c) => c.id === 'nourish-score')!;
  const publishBody = () => ({
    ...(scoreCase.body() as Record<string, unknown>),
    recipePubkey: MARK.recipePubkey,
    recipeDTag: MARK.recipeId,
    contentHash: 'c'.repeat(64),
    title: 'Stew',
    reason: MARK.reason
  });
  // A throwaway service key (hex). Synthetic; signs only fake relay traffic.
  const SERVICE_KEY = '1'.repeat(64);

  beforeEach(() => {
    FakeRelaySocket.urls = [];
    vi.stubGlobal('WebSocket', FakeRelaySocket);
  });

  async function post(load: () => Promise<{ POST: (e: any) => Response | Promise<Response> }>, url: string) {
    fetchSpy.mockImplementation(providerFetch('success', scoreCase.goodOutput));
    const { POST } = await load();
    const request = new Request(url, {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify(publishBody())
    });
    return POST({ request, platform: { env: memberEnv({ NOTIFICATION_PRIVATE_KEY: SERVICE_KEY }) } });
  }

  it('user scoring: publishes through the relay sockets, logs no recipe identifiers', async () => {
    const res = await post(scoreCase.load, 'https://zap.cooking/api/nourish');
    expect(res.status).toBe(200);
    expect(FakeRelaySocket.urls.length).toBeGreaterThan(0); // the real publisher ran
    expect(logs.some((l) => l.includes('[Nourish Publisher] Published to'))).toBe(true);
    expectNoMarkersLogged();
  });

  it('admin rescore: generic action/outcome only — no admin pubkey, target or reason', async () => {
    const res = await post(
      () => import('../../../routes/api/admin/nourish/rescore/+server'),
      'https://zap.cooking/api/admin/nourish/rescore'
    );
    expect(res.status).toBe(200);
    expect(FakeRelaySocket.urls.length).toBeGreaterThan(0);
    expect(logs.some((l) => l.includes('[Nourish Rescore] action=rescore outcome=started'))).toBe(true);
    expect(logs.some((l) => l.includes('[Nourish Rescore] action=rescore outcome=published'))).toBe(true);
    expectNoMarkersLogged();
  });

  it('publisher failure (relay socket throws) logs no identifiers or exception text', async () => {
    const prePublishSockets = STORED_SCORE_RELAYS.length + RECIPE_FETCH_RELAYS.length;
    let socketsOpened = 0;
    vi.stubGlobal(
      'WebSocket',
      class extends FakeRelaySocket {
        constructor(url: string) {
          socketsOpened += 1;
          // Let pre-score lookup sockets complete with EOSE, then fail publish sockets.
          if (socketsOpened > prePublishSockets) {
            throw new Error(`connect failed ${url} ${MARK.recipeId}`);
          }
          super(url);
        }
      }
    );
    const res = await post(scoreCase.load, 'https://zap.cooking/api/nourish');
    expect(res.status).toBe(200); // publish is best-effort on the user route
    expectNoMarkersLogged();
  });

  it('stored-score read failure (relay socket throws) returns 503 and logs no identifiers or exception text', async () => {
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          throw new Error(`connect failed ${url} ${MARK.recipeId}`);
        }
      }
    );
    const res = await post(scoreCase.load, 'https://zap.cooking/api/nourish');
    expect(res.status).toBe(503);
    expectNoMarkersLogged();
  });
});
