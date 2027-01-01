/**
 * gpt-6-luna at every AI call site — MOCKED.
 *
 * Each feature's real route handler is run twice against a mocked
 * provider: once on its default model, once with the per-feature preview
 * override `AI_<FEATURE>_MODEL=gpt-6-luna`. Asserts that:
 *   - the default body is unchanged (max_tokens, temperature as before)
 *   - the Luna body differs ONLY in the model-shaped keys:
 *     max_tokens → max_completion_tokens, + reasoning_effort "none",
 *     − temperature (Luna sampling support is unverified)
 *   - messages, image parts and response_format are identical
 *   - the route's response contract and output validation still hold
 *   - the override touches only the feature it names
 *
 * Synthetic inputs, no network, no paid calls. This proves wiring, not
 * Luna's output quality: see docs/ai/luna.md for the live smoke tests
 * required before any production traffic moves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { featureEnvKey, AI_FEATURE_DEFAULTS } from '../config';
import { AI_FEATURES } from '../types';
import {
  ALL_MARKERS,
  FEATURE_CASES,
  MARK,
  MEAL_PLAN_OUTPUT,
  MockEoseRelaySocket,
  makeEvent,
  memberEnv,
  providerFetch,
  type FeatureCase,
  type ProviderMode
} from './featureCases';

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

const LUNA = 'gpt-6-luna';
const fetchSpy = vi.fn();
let logs: string[] = [];

beforeEach(() => {
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('WebSocket', MockEoseRelaySocket);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.checkPerIpRateLimit.mockReset().mockResolvedValue({ limited: false, ipHash: 'x' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Body = Record<string, unknown> & { messages: unknown[] };

function providerBodies(): Body[] {
  return fetchSpy.mock.calls
    .filter((c: unknown[]) => String(c[0]).startsWith('https://api.openai.com/'))
    .map((c: unknown[]) => JSON.parse(String((c[1] as RequestInit).body)) as Body);
}

async function run(c: FeatureCase, env: Record<string, unknown>, mode: ProviderMode = 'success') {
  fetchSpy.mockImplementation(providerFetch(mode, c.goodOutput));
  const { POST } = await c.load();
  const res = await POST(makeEvent(c, memberEnv(env)));
  return { status: res.status, data: await res.json(), bodies: providerBodies() };
}

function without(body: Body, keys: string[]) {
  const copy: Record<string, unknown> = { ...body };
  for (const k of keys) delete copy[k];
  return copy;
}

function expectNoMarkersLogged() {
  const all = logs.join('\n');
  for (const marker of ALL_MARKERS) {
    if (all.includes(marker)) throw new Error(`privacy marker "${marker}" reached the logs`);
  }
}

describe('coverage', () => {
  it('the cases cover all nine AI features', () => {
    const covered = new Set(FEATURE_CASES.map((c) => c.feature));
    expect(AI_FEATURES.length).toBe(9);
    for (const f of AI_FEATURES) expect(covered.has(f)).toBe(true);
  });

  it('no feature defaults to Luna (production defaults unchanged)', () => {
    for (const f of AI_FEATURES) {
      expect(AI_FEATURE_DEFAULTS[f].model).not.toBe(LUNA);
      expect(['gpt-4.1-mini', 'gpt-4o-mini']).toContain(AI_FEATURE_DEFAULTS[f].model);
    }
  });
});

for (const c of FEATURE_CASES) {
  describe(`${c.id} on gpt-6-luna (mocked)`, () => {
    const override = { [featureEnvKey(c.feature, 'MODEL')]: LUNA };

    it('default model: unchanged legacy body', async () => {
      const { status, data, bodies } = await run(c, {});
      expect(c.isSuccess(status, data)).toBe(true);
      expect(bodies).toHaveLength(1);
      const body = bodies[0];
      expect(body.model).toBe(AI_FEATURE_DEFAULTS[c.feature].model);
      expect(typeof body.max_tokens).toBe('number');
      expect('max_completion_tokens' in body).toBe(false);
      expect('reasoning_effort' in body).toBe(false);
    });

    it('preview override: Luna-shaped body, same content, same response contract', async () => {
      const legacy = (await run(c, {})).bodies[0];
      fetchSpy.mockReset();
      logs = [];
      const { status, data, bodies } = await run(c, override);

      expect(c.isSuccess(status, data)).toBe(true);
      if (c.validate) expect(c.validate(data)).toBe(true);
      expect(bodies).toHaveLength(1);
      const luna = bodies[0];

      expect(luna.model).toBe(LUNA);
      expect(luna.max_completion_tokens).toBe(legacy.max_tokens);
      expect(luna.reasoning_effort).toBe('none');
      for (const key of ['max_tokens', 'temperature', 'top_p', 'presence_penalty', 'frequency_penalty']) {
        expect(key in luna).toBe(false);
      }
      // Everything else — messages, image parts, response_format — is identical.
      expect(without(luna, ['model', 'max_completion_tokens', 'reasoning_effort'])).toEqual(
        without(legacy, ['model', 'max_tokens', 'temperature'])
      );

      expect(logs.some((l) => l.startsWith('[ai] ') && l.includes(`feature=${c.feature}`) && l.includes(`model=${LUNA}`))).toBe(true);
      expectNoMarkersLogged();
    });

    it('the override is scoped to its own feature', async () => {
      const other = AI_FEATURES.find((f) => f !== c.feature)!;
      const { bodies } = await run(c, { [featureEnvKey(other, 'MODEL')]: LUNA });
      expect(bodies[0].model).toBe(AI_FEATURE_DEFAULTS[c.feature].model);
    });

    if (c.structured) {
      it('malformed Luna output still fails through the route\'s existing parse path', async () => {
        const { status, bodies } = await run(c, override, 'malformed');
        expect(status).toBeGreaterThanOrEqual(400);
        expect(bodies).toHaveLength(1);
        expectNoMarkersLogged();
      });
    }
  });
}

describe('feature specifics on Luna', () => {
  const byId = (id: string) => FEATURE_CASES.find((c) => c.id === id)!;

  it('Cheffy chat: history and system prompt are forwarded intact', async () => {
    const c = byId('cheffy-chat');
    const { bodies } = await run(c, { AI_CHEFFY_CHAT_MODEL: LUNA });
    const roles = (bodies[0].messages as { role: string }[]).map((m) => m.role);
    expect(roles[0]).toBe('system');
    expect(roles).toContain('assistant');
    expect(roles[roles.length - 1]).toBe('user');
  });

  it('meal plan: strict json_schema is sent and the plan validator holds', async () => {
    const c = byId('meal-plan');
    const { status, data, bodies } = await run(c, { AI_MEAL_PLAN_MODEL: LUNA });
    expect(status).toBe(200);
    const format = bodies[0].response_format as { type: string; json_schema: { strict: boolean } };
    expect(format.type).toBe('json_schema');
    expect(format.json_schema.strict).toBe(true);
    expect(Array.isArray(data.plan?.meals) || typeof data.plan === 'object').toBe(true);
  });

  it('meal plan: a schema rejection falls back to json_object, still Luna-shaped, once', async () => {
    const c = byId('meal-plan');
    let n = 0;
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith('https://api.openai.com/')) return providerFetch('success', '')(input, init);
      n++;
      return providerFetch(n === 1 ? 'schema-400' : 'success', MEAL_PLAN_OUTPUT)(input, init);
    });
    const { POST } = await c.load();
    const res = await POST(makeEvent(c, memberEnv({ AI_MEAL_PLAN_MODEL: LUNA })));
    expect(res.status).toBe(200);
    const bodies = providerBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].response_format).toEqual({ type: 'json_object' });
    for (const b of bodies) {
      expect(b.model).toBe(LUNA);
      expect(b.reasoning_effort).toBe('none');
      expect('temperature' in b).toBe(false);
    }
  });

  it('meal plan: a Luna rejection of an unsupported parameter is not retried', async () => {
    const { status, bodies } = await run(byId('meal-plan'), { AI_MEAL_PLAN_MODEL: LUNA }, 'temperature-400');
    expect(status).toBe(500);
    expect(bodies).toHaveLength(1);
  });

  for (const id of ['pantry-scan', 'photo-ask', 'note-review']) {
    it(`${id}: the photo reaches Luna as an image_url part`, async () => {
      const c = byId(id);
      const { bodies } = await run(c, { [featureEnvKey(c.feature, 'MODEL')]: LUNA });
      const parts = (bodies[0].messages as { content: unknown }[])
        .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []))
        .filter((p) => p.type === 'image_url');
      expect(parts.length).toBe(1);
    });
  }

  for (const id of ['nourish-score', 'nourish-scan']) {
    it(`${id}: Luna's score sheet passes the core-score gate`, async () => {
      const c = byId(id);
      const { data } = await run(c, { [featureEnvKey(c.feature, 'MODEL')]: LUNA });
      expect(typeof data.scores.overall.score).toBe('number');
      expect(typeof data.scores.gut.score).toBe('number');
    });

    it(`${id}: an incomplete Luna score sheet is rejected`, async () => {
      const c = byId(id);
      fetchSpy.mockImplementation(providerFetch('success', JSON.stringify({ gut: { score: 5 } })));
      const { POST } = await c.load();
      const res = await POST(makeEvent(c, memberEnv({ [featureEnvKey(c.feature, 'MODEL')]: LUNA })));
      expect(res.status).toBe(500);
    });
  }

  for (const id of ['recipe-extract (text)', 'recipe-extract (url, public)']) {
    it(`${id}: Luna's structured recipe is normalized`, async () => {
      const c = byId(id);
      const { data } = await run(c, { AI_RECIPE_EXTRACT_MODEL: LUNA });
      expect(typeof data.recipe.title).toBe('string');
      expect(Array.isArray(data.recipe.ingredients)).toBe(true);
    });
  }
});
