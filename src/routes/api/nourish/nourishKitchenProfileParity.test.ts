/**
 * Cooking preferences beta must not touch Nourish's public side: the model
 * request, the score response, the published event (tags + content) and
 * the prompt version are identical with the flag on or off. Mocked
 * provider, synthetic recipe.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { finalizeEvent } from 'nostr-tools';
import { env as publicEnv } from '$env/dynamic/public';
import { CORE_NOURISH_DIMENSIONS } from '$lib/nourish/scoreSheet';
import { MARK, memberEnv } from '$lib/server/ai/eval/featureCases';

const mocks = vi.hoisted(() => ({
  verifyNip98: vi.fn(),
  checkMembership: vi.fn(),
  publishNourishEvent: vi.fn()
}));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));
vi.mock('$lib/nourish/nourishPublisher.server', async (orig: () => Promise<unknown>) => {
  const real = (await orig()) as typeof import('$lib/nourish/nourishPublisher.server');
  return { ...real, publishNourishEvent: mocks.publishNourishEvent };
});

import { POST as SCORE } from './+server';
import { POST as SCAN } from './scan/+server';
import { buildNourishEventParts } from '$lib/nourish/nourishPublisher.server';

const HEX = (c: string) => c.repeat(64);
const sheet = (() => {
  const s: Record<string, unknown> = {};
  for (const d of CORE_NOURISH_DIMENSIONS) s[d] = { score: 6, label: 'Moderate', reason: 'r' };
  return {
    ...s,
    summary: 'Synthetic stew.',
    improvements: ['Add greens'],
    ingredients: [],
    macros: { per100g: [] }
  };
})();

const AUTHOR_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 23);
const SIGNED_RECIPE = finalizeEvent(
  {
    kind: 30023,
    created_at: 1700000100,
    tags: [
      ['d', 'synthetic-stew'],
      ['title', 'Synthetic Stew']
    ],
    content: '## Details\n- 🍽️ Servings: 4\n\n## Ingredients\n- 1 cup lentils\n- 1 onion\n\n## Directions\n1. Simmer.'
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

const scoreBody = {
  eventId: SIGNED_RECIPE.id,
  recipeEvent: SIGNED_RECIPE,
  title: 'Synthetic Stew',
  ingredients: ['1 cup lentils', '1 onion'],
  tags: [],
  servings: '4',
  recipePubkey: SIGNED_RECIPE.pubkey,
  recipeDTag: 'synthetic-stew',
  contentHash: HEX('c')
};

const providerBodies: unknown[] = [];

async function run(handler: (e: any) => any, url: string, body: unknown, flag: 'on' | 'off') {
  if (flag === 'on') publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED = 'true';
  else delete publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED;
  providerBodies.length = 0;
  mocks.publishNourishEvent.mockClear();
  const res = (await handler({
    request: new Request(url, {
      method: 'POST',
      headers: { authorization: 'Nostr synthetic' },
      body: JSON.stringify(body)
    }),
    platform: {
      env: memberEnv({
        NOTIFICATION_PRIVATE_KEY: HEX('1'),
        ...(flag === 'on' ? { PUBLIC_KITCHEN_PROFILE_ENABLED: 'true' } : {})
      })
    }
  })) as Response;
  const published = mocks.publishNourishEvent.mock.calls.map(([opts]: any[]) => {
    const { privateKey: _k, updatedAt: _u, ...input } = opts;
    return buildNourishEventParts(input);
  });
  return {
    status: res.status,
    json: await res.json(),
    provider: structuredClone(providerBodies),
    published
  };
}

beforeEach(() => {
  // Both runs must see the same clock: createdAt is part of the response.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
  for (const level of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: MARK.pubkey });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active', found: true });
  mocks.publishNourishEvent.mockReset().mockResolvedValue(true);
  vi.stubGlobal('WebSocket', EmptyRelaySocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      providerBodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(sheet) } }] }),
        { status: 200 }
      );
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  delete publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Nourish public side is identical with the beta on or off', () => {
  it('/api/nourish: model request, response and published event', async () => {
    const off = await run(SCORE, 'https://zap.cooking/api/nourish', scoreBody, 'off');
    const on = await run(SCORE, 'https://zap.cooking/api/nourish', scoreBody, 'on');
    expect(off.status).toBe(200);
    expect(off.published).toHaveLength(1);
    expect(on).toEqual(off);
  });

  it('/api/nourish/scan: model request and response', async () => {
    const body = { text: 'lentil stew with onion' };
    const off = await run(SCAN, 'https://zap.cooking/api/nourish/scan', body, 'off');
    const on = await run(SCAN, 'https://zap.cooking/api/nourish/scan', body, 'on');
    expect(off.status).toBe(200);
    expect(on).toEqual(off);
  });

  it('no scoring, publishing or request-building module reads the profile', () => {
    for (const file of [
      'src/routes/api/nourish/+server.ts',
      'src/routes/api/nourish/scan/+server.ts',
      'src/routes/api/admin/nourish/rescore/+server.ts',
      'src/lib/nourish/scoringEngine.server.ts',
      'src/lib/nourish/nourishPublisher.server.ts',
      'src/lib/nourish/index.ts',
      'src/components/nourish/NourishModal.svelte',
      'src/routes/nourish/+page.svelte'
    ]) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/kitchenProfile/i);
    }
  });
});
