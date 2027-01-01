/**
 * AI evaluation harness — MOCKED baseline.
 *
 * Runs every AI feature's real route handler against a mocked provider
 * with synthetic inputs, and reads the metrics back out of the client's
 * own `[ai]` log line (so the instrumentation itself is what's tested).
 *
 * What is MEASURED here (real, from the code under test):
 *   - request payload size the route actually builds (req_chars)
 *   - structured-output validity of what the route returns
 *   - how each failure mode surfaces (HTTP status, normalized category)
 *   - timeout behavior and that it never retries
 *
 * What is ESTIMATED (not measured — no real model is called):
 *   - token counts: ~4 characters per text token + a fixed per-image
 *     allowance, injected as the mock's `usage`
 *   - cost per successful task: those estimates × list prices (pricing.ts)
 *
 * What is MOCKED and meaningless as a performance number:
 *   - duration and time-to-first-byte (milliseconds of harness overhead).
 *     Real latency needs real inference: see docs/ai/phase-1-report.md.
 *
 * No network, no paid calls, no production data. `pnpm ai:eval` writes
 * the report to tmp/ai-eval/ (gitignored); plain `pnpm test` just runs
 * the assertions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { featureEnvKey } from '../config';
import { estimateCostUsd } from './pricing';
import {
  FEATURE_CASES,
  MARK,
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

type AiLine = Record<string, string>;
let aiLines: AiLine[] = [];
let lastMaxTokens = 0;
const fetchSpy = vi.fn();

function parseAiLine(line: string): AiLine | null {
  if (!line.startsWith('[ai] ')) return null;
  return Object.fromEntries(
    line
      .slice(5)
      .split(' ')
      .map((kv) => kv.split('=') as [string, string])
  );
}

beforeEach(() => {
  aiLines = [];
  for (const level of ['log', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation((first?: unknown) => {
      const parsed = typeof first === 'string' ? parseAiLine(first) : null;
      if (parsed) aiLines.push(parsed);
    });
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('WebSocket', MockEoseRelaySocket);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.hasActiveMembership.mockReset().mockResolvedValue(true);
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.checkPerIpRateLimit.mockReset().mockResolvedValue({ limited: false, ipHash: 'x' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Token estimate from the body the route actually sent. */
function estimateUsage(c: FeatureCase, body: string) {
  const req = JSON.parse(body) as { messages: { content: unknown }[]; max_tokens: number };
  lastMaxTokens = req.max_tokens;
  let textChars = 0;
  let images = 0;
  for (const m of req.messages) {
    if (typeof m.content === 'string') textChars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content as { type: string; text?: string }[]) {
        if (part.type === 'text') textChars += part.text?.length ?? 0;
        else images++;
      }
    }
  }
  const prompt_tokens = Math.ceil(textChars / 4) + images * (c.imageTokens ?? 85);
  const completion_tokens = Math.ceil(c.goodOutput.length / 4);
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

async function runCase(c: FeatureCase, mode: ProviderMode) {
  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const usage =
      String(input).startsWith('https://api.openai.com/') && init?.body
        ? estimateUsage(c, String(init.body))
        : undefined;
    return providerFetch(mode, c.goodOutput, usage)(input, init);
  });
  const { POST } = await c.load();
  const env = memberEnv({ [featureEnvKey(c.feature, 'TIMEOUT_MS')]: '1000' });
  let res: Response;
  if (mode === 'hang') {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = POST(makeEvent(c, env));
    await vi.advanceTimersByTimeAsync(1001);
    res = await pending;
    vi.useRealTimers();
  } else {
    res = await POST(makeEvent(c, env));
  }
  const data = await res.json();
  // First [ai] line is the call; a second (same id) marks bad output.
  const call = aiLines[0];
  const outcome = aiLines[aiLines.length - 1]?.outcome;
  return { status: res.status, data, call, outcome, providerCalls: fetchSpy.mock.calls.filter((x: unknown[]) => String(x[0]).startsWith('https://api.openai.com/')).length };
}

interface FeatureReport {
  case: string;
  feature: string;
  model: string;
  requestChars: number;
  estInputTokens: number;
  estOutputTokens: number;
  estCostPerSuccessUsd: number | null;
  /** Input estimate + the route's real max_tokens: a per-call ceiling. */
  maxOutputTokens: number;
  estCostCeilingUsd: number | null;
  mockedDurationMs: number;
  mockedTtfbMs: number | null;
  structuredValid: boolean | null;
  malformedRejected: boolean | null;
  timeout: { status: number; outcome: string };
  failureStatuses: Record<string, number>;
  providerCallsPerRequest: number;
}

const report: FeatureReport[] = [];

describe('AI eval harness (mocked provider, synthetic data)', () => {
  for (const c of FEATURE_CASES) {
    it(c.id, async () => {
      const ok = await runCase(c, 'success');
      expect(c.isSuccess(ok.status, ok.data)).toBe(true);
      expect(ok.call?.outcome).toBe('ok');
      const okMaxTokens = lastMaxTokens;

      const failureStatuses: Record<string, number> = {};
      let maxCalls = ok.providerCalls;
      for (const mode of ['upstream-500', 'rate-limit', 'network', 'empty'] as ProviderMode[]) {
        fetchSpy.mockReset();
        aiLines = [];
        const r = await runCase(c, mode);
        failureStatuses[mode] = r.status;
        maxCalls = Math.max(maxCalls, r.providerCalls);
        expect(r.status).toBeGreaterThanOrEqual(400);
      }

      let malformedRejected: boolean | null = null;
      if (c.structured) {
        fetchSpy.mockReset();
        aiLines = [];
        const r = await runCase(c, 'malformed');
        malformedRejected = r.status >= 400 && r.outcome === 'invalid_output';
        expect(malformedRejected).toBe(true);
      }

      fetchSpy.mockReset();
      aiLines = [];
      const t = await runCase(c, 'hang');
      expect(t.outcome).toBe('timeout');
      expect(t.providerCalls).toBe(1);

      const model = ok.call.model;
      const inTok = Number(ok.call.tokens_in);
      const outTok = Number(ok.call.tokens_out);
      report.push({
        case: c.id,
        feature: c.feature,
        model,
        requestChars: Number(ok.call.req_chars),
        estInputTokens: inTok,
        estOutputTokens: outTok,
        estCostPerSuccessUsd: estimateCostUsd(model, inTok, outTok) ?? null,
        maxOutputTokens: okMaxTokens,
        estCostCeilingUsd: estimateCostUsd(model, inTok, okMaxTokens) ?? null,
        mockedDurationMs: Number(ok.call.ms),
        mockedTtfbMs: ok.call.ttfb_ms ? Number(ok.call.ttfb_ms) : null,
        structuredValid: c.validate ? c.validate(ok.data) : null,
        malformedRejected,
        timeout: { status: t.status, outcome: t.outcome },
        failureStatuses,
        providerCallsPerRequest: maxCalls
      });
      expect(maxCalls).toBe(1);
    });
  }
});

// Runs last (tests in a file run in order): writes the report when asked.
it('writes the eval report when AI_EVAL_REPORT is set', () => {
  expect(report.length).toBe(FEATURE_CASES.length);
  const path = process.env.AI_EVAL_REPORT;
  if (!path) return;
  const md = [
    '# AI eval baseline (MOCKED provider, synthetic inputs)',
    '',
    'req_chars is measured from the real route code. Tokens and cost are ESTIMATES',
    '(~4 chars/token + per-image allowance, list prices). Durations are mocked harness',
    'overhead, not inference latency.',
    '',
    '| case | model | req_chars | est. tokens in/out | est. $/success (synthetic output) | max_tokens | est. $ ceiling | structured valid | malformed rejected | timeout | 500 / 429 / network / empty |',
    '|---|---|---:|---:|---:|---:|---:|---|---|---|---|',
    ...report.map(
      (r) =>
        `| ${r.case} | ${r.model} | ${r.requestChars} | ${r.estInputTokens} / ${r.estOutputTokens} | ${
          r.estCostPerSuccessUsd === null ? 'n/a' : r.estCostPerSuccessUsd.toFixed(6)
        } | ${r.maxOutputTokens} | ${r.estCostCeilingUsd === null ? 'n/a' : r.estCostCeilingUsd.toFixed(6)} | ${r.structuredValid ?? 'n/a (free text)'} | ${r.malformedRejected ?? 'n/a'} | ${r.timeout.status} ${r.timeout.outcome} | ${[
          'upstream-500',
          'rate-limit',
          'network',
          'empty'
        ]
          .map((m) => r.failureStatuses[m])
          .join(' / ')} |`
    )
  ].join('\n');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ generatedAt: new Date().toISOString(), mocked: true, report }, null, 2));
  writeFileSync(path.replace(/\.json$/, '') + '.md', md + '\n');
});
