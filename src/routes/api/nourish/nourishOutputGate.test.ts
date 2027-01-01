/**
 * Nourish output gate: model output must carry all eight core score
 * dimensions with valid scores before anything is scored or published.
 * Covers the shared pipeline, /api/nourish/scan, and proves invalid
 * output can't reach the publisher via /api/nourish or admin rescore.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { finalizeEvent } from 'nostr-tools';
import { hasValidCoreScores, CORE_NOURISH_DIMENSIONS } from '$lib/nourish/scoreSheet';
import { runScoringPipeline } from '$lib/nourish/scoringEngine.server';
import { createAiClient } from '$lib/server/ai';
import type { AiProviderAdapter } from '$lib/server/ai';
import { MARK, memberEnv, providerFetch } from '$lib/server/ai/eval/featureCases';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn(),
  publishNourishEvent: vi.fn()
}));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));
vi.mock('$lib/nourish/nourishPublisher.server', () => ({
  publishNourishEvent: mocks.publishNourishEvent
}));

import { POST as SCORE } from './+server';
import { POST as SCAN } from './scan/+server';
import { POST as RESCORE } from '../admin/nourish/rescore/+server';

const dim = (score: unknown) => ({ score, label: 'Moderate', reason: 'r' });
function sheet(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {};
  for (const d of CORE_NOURISH_DIMENSIONS) base[d] = dim(5);
  return { ...base, summary: 's', improvements: [], ingredients: [], ...overrides };
}

const INVALID: [string, unknown][] = [
  ['empty object {}', {}],
  ['unrelated object', { recipe: 'stew', rating: 9 }],
  ['incomplete sheet (heartHealth missing)', (() => { const s = sheet(); delete (s as any).heartHealth; return s; })()],
  ['score as a string', sheet({ gut: dim('7') })],
  ['score out of range', sheet({ protein: dim(11) })],
  ['dimension not an object', sheet({ realFood: 6 })]
];
const VALID_WITH_ZERO = sheet({ protein: dim(0) });

describe('hasValidCoreScores', () => {
  for (const [label, value] of INVALID) {
    it(`rejects ${label}`, () => expect(hasValidCoreScores(value)).toBe(false));
  }
  it('accepts a complete sheet with a zero score', () => {
    expect(hasValidCoreScores(VALID_WITH_ZERO)).toBe(true);
  });
  it('does not require optional fields (kidFriendly, summary, ingredients)', () => {
    const bare: Record<string, unknown> = {};
    for (const d of CORE_NOURISH_DIMENSIONS) bare[d] = { score: 3 };
    expect(hasValidCoreScores(bare)).toBe(true);
  });
});

function aiReturning(text: string) {
  const adapter: AiProviderAdapter = {
    id: 'openai',
    credentialEnv: 'OPENAI_API_KEY',
    send: async () => ({ ok: true, text, requestChars: 1 })
  };
  return createAiClient(null, {
    read: (k) => (k === 'OPENAI_API_KEY' ? 'k' : undefined),
    providers: { openai: adapter }
  });
}
const INPUT = { title: 'Stew', ingredients: ['1 cup beans'], tags: [], servings: '2' };

const AUTHOR_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 17);
const SIGNED_RECIPE = finalizeEvent(
  {
    kind: 30023,
    created_at: 1700000100,
    tags: [
      ['d', 'stew'],
      ['title', 'Stew']
    ],
    content: '## Details\n- 🍽️ Servings: 2\n\n## Ingredients\n- 1 cup beans\n\n## Directions\n1. Simmer.'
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

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal('WebSocket', EmptyRelaySocket);
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.publishNourishEvent.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('shared scoring pipeline', () => {
  for (const [label, value] of INVALID) {
    it(`${label} → the existing parse error`, async () => {
      const r = await runScoringPipeline(aiReturning(JSON.stringify(value)), INPUT);
      expect(r).toEqual({ ok: false, status: 500, error: 'Failed to parse analysis. Please try again.' });
    });
  }

  it('a valid sheet with a zero keeps the zero', async () => {
    const r = await runScoringPipeline(aiReturning(JSON.stringify(VALID_WITH_ZERO)), INPUT);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.scores.protein.score).toBe(0);
      expect(r.scores.gut.score).toBe(5);
      expect(typeof r.scores.overall.score).toBe('number');
    }
  });
});

const HEX = (c: string) => c.repeat(64);
function post(handler: (e: any) => any, url: string, body: unknown) {
  return handler({
    request: new Request(url, {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify(body)
    }),
    platform: { env: memberEnv({ NOTIFICATION_PRIVATE_KEY: HEX('1') }) }
  }) as Promise<Response>;
}
const stubModel = (value: unknown) =>
  vi.stubGlobal('fetch', vi.fn(providerFetch('success', JSON.stringify(value))));

const scoreBody = {
  eventId: SIGNED_RECIPE.id,
  recipeEvent: SIGNED_RECIPE,
  title: 'Stew',
  ingredients: ['1 cup beans'],
  tags: [],
  servings: '2',
  recipePubkey: SIGNED_RECIPE.pubkey,
  recipeDTag: 'stew',
  contentHash: HEX('c')
};

describe('/api/nourish/scan', () => {
  for (const [label, value] of INVALID) {
    it(`${label} → 500 parse error`, async () => {
      stubModel(value);
      const res = await post(SCAN, 'https://zap.cooking/api/nourish/scan', { text: 'oatmeal with berries' });
      expect(res.status).toBe(500);
      expect((await res.json()).error).toBe('Failed to parse analysis. Please try again.');
    });
  }
  it('valid sheet with a zero → 200, zero kept', async () => {
    stubModel(VALID_WITH_ZERO);
    const res = await post(SCAN, 'https://zap.cooking/api/nourish/scan', { text: 'oatmeal with berries' });
    expect(res.status).toBe(200);
    expect((await res.json()).scores.protein.score).toBe(0);
  });
});

describe('invalid output never reaches the publisher', () => {
  for (const [label, value] of INVALID) {
    it(`/api/nourish: ${label}`, async () => {
      stubModel(value);
      const res = await post(SCORE, 'https://zap.cooking/api/nourish', scoreBody);
      expect(res.status).toBe(500);
      expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
    });

    it(`admin rescore: ${label}`, async () => {
      stubModel(value);
      const res = await post(RESCORE, 'https://zap.cooking/api/admin/nourish/rescore', scoreBody);
      expect(res.status).toBe(500);
      expect(mocks.publishNourishEvent).not.toHaveBeenCalled();
    });
  }

  it('/api/nourish: a valid sheet (with a zero) is published', async () => {
    stubModel(VALID_WITH_ZERO);
    const res = await post(SCORE, 'https://zap.cooking/api/nourish', scoreBody);
    expect(res.status).toBe(200);
    expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
    expect(mocks.publishNourishEvent.mock.calls[0][0].scores.protein.score).toBe(0);
  });

  it('admin rescore: a valid sheet is published', async () => {
    stubModel(VALID_WITH_ZERO);
    const res = await post(RESCORE, 'https://zap.cooking/api/admin/nourish/rescore', scoreBody);
    expect(res.status).toBe(200);
    expect(mocks.publishNourishEvent).toHaveBeenCalledTimes(1);
  });
});
