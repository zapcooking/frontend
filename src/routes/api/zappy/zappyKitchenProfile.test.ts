/**
 * POST /api/zappy with the cooking-preferences beta field. Mocked provider,
 * synthetic member; checks the exact messages that would reach the model.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env as publicEnv } from '$env/dynamic/public';

const mocks = vi.hoisted(() => ({ verifyNip98: vi.fn(), checkMembership: vi.fn() }));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verifyNip98 }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.checkMembership }));

import { POST } from './+server';

const ENDPOINT = 'https://zap.cooking/api/zappy';
const fetchMock = vi.fn();

function call(body: unknown, flag?: string) {
  if (flag === undefined) delete publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED;
  else publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED = flag;
  return POST({
    request: new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Nostr synthetic' },
      body: JSON.stringify(body)
    }),
    platform: {
      env: {
        OPENAI_API_KEY: 'test-key',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'secret'
      }
    }
  } as any) as Promise<Response>;
}

/** The provider request body (the only outbound call). */
function providerBody() {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Synthetic reply' } }] }), {
        status: 200
      })
  );
  mocks.verifyNip98.mockReset().mockResolvedValue({ ok: true, pubkey: 'c'.repeat(64) });
  mocks.checkMembership.mockReset().mockResolvedValue({ state: 'active' });
  delete publicEnv.PUBLIC_KITCHEN_PROFILE_ENABLED;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PROFILE = { householdServings: 4, weeknightMaxMinutes: 25, pantryFirst: true };

describe('flag on', () => {
  it('adds one system note built only from the validated fields', async () => {
    const res = await call(
      {
        prompt: 'dinner tonight?',
        mode: 'chat',
        kitchenProfile: { ...PROFILE, pantryIngredients: ['SECRET-PANTRY'], note: 'INJECT' }
      },
      'true'
    );
    expect(res.status).toBe(200);
    const { messages } = providerBody();
    expect(messages.map((m: any) => m.role)).toEqual(['system', 'system', 'user']);
    expect(messages[1].content).toContain('size recipes for 4 servings');
    expect(messages[1].content).toContain('about 25 minutes');
    expect(messages[1].content).toContain('Pantry first');
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain('SECRET-PANTRY');
    expect(wire).not.toContain('INJECT');
    expect(messages[2].content).toBe('dinner tonight?');
  });

  it('a partial payload sends only those fields', async () => {
    await call({ prompt: 'dinner?', mode: 'chat', kitchenProfile: { weeknightMaxMinutes: 20 } }, 'true');
    const note = providerBody().messages[1].content;
    expect(note).toContain('about 20 minutes');
    expect(note).not.toContain('Household');
    expect(note).not.toContain('Pantry first');
  });

  it('invalid payload → no note', async () => {
    await call(
      { prompt: 'dinner?', mode: 'chat', kitchenProfile: { householdServings: 'lots' } },
      'true'
    );
    expect(providerBody().messages).toHaveLength(2);
  });

  it('format mode ignores it', async () => {
    await call({ prompt: 'Recipe: toast', mode: 'format', kitchenProfile: PROFILE }, 'true');
    expect(providerBody().messages).toHaveLength(2);
  });
});

describe('flag off', () => {
  it('ignores the field: provider body identical to a request without it', async () => {
    expect((await call({ prompt: 'dinner tonight?', mode: 'chat' })).status).toBe(200);
    const without = providerBody();
    fetchMock.mockClear();
    const off = await call({ prompt: 'dinner tonight?', mode: 'chat', kitchenProfile: PROFILE }, 'false');
    expect(off.status).toBe(200);
    expect(providerBody()).toEqual(without);
    fetchMock.mockClear();
    await call({ prompt: 'dinner tonight?', mode: 'chat', kitchenProfile: PROFILE });
    expect(providerBody()).toEqual(without);
  });

  it('only the exact value "true" turns it on', async () => {
    await call({ prompt: 'dinner?', mode: 'chat', kitchenProfile: { householdServings: 2 } }, 'TRUE ');
    expect(providerBody().messages).toHaveLength(2);
  });
});
