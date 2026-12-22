/**
 * The AI client: routing, credentials, disable switches, timeouts,
 * cancellation, failure normalization, the no-retry / no-fallback
 * guarantees, and its single log line.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAiClient } from './client';
import { AiError } from './errors';
import type { AiProviderAdapter, AiRequest, ProviderCall, ProviderOutcome } from './types';

const ok = (text = 'hello'): ProviderOutcome => ({
  ok: true,
  text,
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  httpStatus: 200,
  ttfbMs: 3,
  requestChars: 100
});

function fakeAdapter(impl: (call: ProviderCall) => Promise<ProviderOutcome>) {
  const send = vi.fn(impl);
  const adapter: AiProviderAdapter = { id: 'openai', credentialEnv: 'OPENAI_API_KEY', send };
  return { adapter, send };
}

const REQ: AiRequest = {
  feature: 'cheffy-chat',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 100
};

let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function client(
  values: Record<string, string>,
  adapter?: AiProviderAdapter,
  extra: { providers?: Record<string, AiProviderAdapter> } = {}
) {
  return createAiClient(null, {
    read: (k) => values[k],
    providers: extra.providers ?? (adapter ? { openai: adapter } : {})
  });
}

describe('routing and model selection', () => {
  it('sends the feature default model to the configured provider', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].model).toBe('gpt-4.1-mini');
    expect(send.mock.calls[0][0].credential).toBe('k');
    if (result.ok) {
      expect(result.text).toBe('hello');
      expect(result.meta).toMatchObject({ feature: 'cheffy-chat', provider: 'openai', model: 'gpt-4.1-mini' });
      expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    }
  });

  it('applies a per-feature model override', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    await client({ OPENAI_API_KEY: 'k', AI_CHEFFY_CHAT_MODEL: 'gpt-4.1' }, adapter).generate(REQ);
    expect(send.mock.calls[0][0].model).toBe('gpt-4.1');
  });

  it('passes generation parameters through untouched', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    await client({ OPENAI_API_KEY: 'k' }, adapter).generate({
      ...REQ,
      temperature: 0.3,
      responseFormat: { type: 'json_object' }
    });
    const call = send.mock.calls[0][0];
    expect(call.temperature).toBe(0.3);
    expect(call.maxOutputTokens).toBe(100);
    expect(call.responseFormat).toEqual({ type: 'json_object' });
  });
});

describe('fails closed — no network call', () => {
  it('missing credential → not_configured', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const c = client({}, adapter);
    expect(c.check('cheffy-chat')?.category).toBe('not_configured');
    const result = await c.generate(REQ);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.category).toBe('not_configured');
    expect(send).not.toHaveBeenCalled();
  });

  it('disabled feature → disabled', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const c = client({ OPENAI_API_KEY: 'k', AI_CHEFFY_CHAT_DISABLED: 'true' }, adapter);
    expect(c.check('cheffy-chat')?.category).toBe('disabled');
    expect(c.check('meal-plan')).toBeNull();
    const result = await c.generate(REQ);
    expect(!result.ok && result.error.category).toBe('disabled');
    expect(send).not.toHaveBeenCalled();
  });

  it('provider configured but not registered → not_configured, never another provider', async () => {
    // Even with a working adapter registered under a different id, an
    // unresolvable provider must not be "helpfully" re-routed.
    const { adapter, send } = fakeAdapter(async () => ok());
    const c = client({ OPENAI_API_KEY: 'k' }, undefined, {
      providers: { someOtherProvider: { ...adapter, id: 'openai' } }
    });
    const result = await c.generate(REQ);
    expect(!result.ok && result.error.category).toBe('not_configured');
    expect(send).not.toHaveBeenCalled();
  });

  it('unknown provider override → not_configured, no fallback to the default', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const c = client({ OPENAI_API_KEY: 'k', AI_CHEFFY_CHAT_PROVIDER: 'tinfoil' }, adapter);
    const result = await c.generate(REQ);
    expect(!result.ok && result.error.category).toBe('not_configured');
    expect(send).not.toHaveBeenCalled();
    // The key NAME is logged so the operator can find the typo.
    expect(String(errorSpy.mock.calls[0][0])).toContain('AI_CHEFFY_CHAT_PROVIDER');
  });

  const malformed: [string, Partial<AiRequest>][] = [
    ['no messages', { messages: [] }],
    ['zero tokens', { maxOutputTokens: 0 }],
    ['fractional tokens', { maxOutputTokens: 10.5 }]
  ];
  for (const [label, patch] of malformed) {
    it(`malformed request (${label}) → invalid_request`, async () => {
      const { adapter, send } = fakeAdapter(async () => ok());
      const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate({ ...REQ, ...patch });
      expect(!result.ok && result.error.category).toBe('invalid_request');
      expect(send).not.toHaveBeenCalled();
    });
  }
});

describe('timeouts and cancellation', () => {
  it('times out a hung provider — even one that ignores its signal', async () => {
    vi.useFakeTimers();
    const { adapter, send } = fakeAdapter(() => new Promise<ProviderOutcome>(() => {}));
    const pending = client({ OPENAI_API_KEY: 'k', AI_CHEFFY_CHAT_TIMEOUT_MS: '2000' }, adapter).generate(REQ);
    await vi.advanceTimersByTimeAsync(2001);
    const result = await pending;
    expect(!result.ok && result.error.category).toBe('timeout');
    expect(send).toHaveBeenCalledTimes(1); // no retry after the timeout
  });

  it('aborts the provider signal on timeout', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const { adapter } = fakeAdapter(
      (call) =>
        new Promise<ProviderOutcome>((resolve) => {
          seen = call.signal;
          call.signal.addEventListener('abort', () =>
            resolve({ ok: false, category: 'network', requestChars: 1 })
          );
        })
    );
    const pending = client({ OPENAI_API_KEY: 'k' }, adapter).generate({ ...REQ, timeoutMs: 1500 });
    await vi.advanceTimersByTimeAsync(1501);
    const result = await pending;
    expect(seen?.aborted).toBe(true);
    expect(!result.ok && result.error.category).toBe('timeout');
  });

  it('uses the feature default when no override is given (cheffy-chat: 45s)', async () => {
    vi.useFakeTimers();
    const { adapter } = fakeAdapter(() => new Promise<ProviderOutcome>(() => {}));
    let settled = false;
    const pending = client({ OPENAI_API_KEY: 'k' }, adapter)
      .generate(REQ)
      .then((r) => {
        settled = true;
        return r;
      });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(!(await pending).ok).toBe(true);
  });

  it('a pre-aborted signal never reaches the provider', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const controller = new AbortController();
    controller.abort();
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate({
      ...REQ,
      signal: controller.signal
    });
    expect(!result.ok && result.error.category).toBe('cancelled');
    expect(send).not.toHaveBeenCalled();
  });

  it('caller cancellation mid-flight → cancelled, and the provider signal aborts', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const { adapter } = fakeAdapter((call) => {
      seen = call.signal;
      return new Promise<ProviderOutcome>(() => {});
    });
    const pending = client({ OPENAI_API_KEY: 'k' }, adapter).generate({
      ...REQ,
      signal: controller.signal
    });
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(!result.ok && result.error.category).toBe('cancelled');
    expect(seen?.aborted).toBe(true);
  });
});

describe('provider failures', () => {
  const categories = ['rate_limited', 'auth', 'upstream', 'network', 'image_unreadable', 'empty_response'] as const;
  for (const category of categories) {
    it(`normalizes ${category} without throwing or retrying`, async () => {
      const { adapter, send } = fakeAdapter(async () => ({
        ok: false,
        category,
        httpStatus: 500,
        requestChars: 10
      }));
      const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(AiError);
        expect(result.error.category).toBe(category);
      }
      expect(send).toHaveBeenCalledTimes(1);
    });
  }

  it('an adapter that throws becomes a network failure, not an exception', async () => {
    const { adapter } = fakeAdapter(async () => {
      throw new Error('boom PRIVATE');
    });
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect(!result.ok && result.error.category).toBe('network');
  });
});

describe('cut-off replies', () => {
  for (const cutOff of ['length', 'filter'] as const) {
    it(`${cutOff}: still ok with the partial text, marked in meta and the log line`, async () => {
      const { adapter, send } = fakeAdapter(async () => ({ ...ok('Step 1. Chop'), cutOff }));
      const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
      expect(result).toMatchObject({ ok: true, text: 'Step 1. Chop', meta: { cutOff } });
      expect(send).toHaveBeenCalledTimes(1); // never asked again
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(String(logSpy.mock.calls[0][0])).toMatch(new RegExp(`outcome=ok .*cut_off=${cutOff}$`));
    });
  }

  it('cut off before any text: the failure is marked too', async () => {
    const { adapter } = fakeAdapter(async () => ({
      ok: false,
      category: 'empty_response',
      cutOff: 'length',
      requestChars: 1
    }));
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect(result.ok).toBe(false);
    expect(result.meta.cutOff).toBe('length');
    expect(String(warnSpy.mock.calls[0][0])).toMatch(/outcome=empty_response .*cut_off=length$/);
  });

  it('a finished reply carries no mark', async () => {
    const { adapter } = fakeAdapter(async () => ok());
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect('cutOff' in result.meta).toBe(false);
  });
});

describe('logging', () => {
  it('writes one allow-listed line per successful call', async () => {
    const { adapter } = fakeAdapter(async () => ok('MODEL-OUTPUT-MARKER'));
    await client({ OPENAI_API_KEY: 'SECRET-KEY-MARKER' }, adapter).generate({
      ...REQ,
      messages: [{ role: 'user', content: 'PROMPT-MARKER' }]
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0][0]);
    expect(line).toMatch(
      /^\[ai\] id=\S+ feature=cheffy-chat provider=openai model=gpt-4\.1-mini outcome=ok http=200 ms=\d+ ttfb_ms=3 req_chars=100 tokens_max=100 tokens_in=10 tokens_out=5 tokens_total=15$/
    );
    const all = JSON.stringify([logSpy.mock.calls, warnSpy.mock.calls, errorSpy.mock.calls]);
    expect(all).not.toContain('MARKER');
  });

  it('logs failures as warnings with the category', async () => {
    const { adapter } = fakeAdapter(async () => ({
      ok: false,
      category: 'rate_limited',
      httpStatus: 429,
      requestChars: 5
    }));
    await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect(String(warnSpy.mock.calls[0][0])).toContain('outcome=rate_limited http=429');
  });

  it('gives every call a fresh request id', async () => {
    const { adapter } = fakeAdapter(async () => ok());
    const c = client({ OPENAI_API_KEY: 'k' }, adapter);
    const a = await c.generate(REQ);
    const b = await c.generate(REQ);
    expect(a.meta.requestId).not.toBe(b.meta.requestId);
  });
});

describe('shared deadline', () => {
  it('a deadline that has already passed makes no provider request', async () => {
    const { adapter, send } = fakeAdapter(async () => ok());
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate({
      ...REQ,
      deadlineAt: Date.now() - 1
    });
    expect(!result.ok && result.error.category).toBe('timeout');
    expect(send).not.toHaveBeenCalled();
  });

  it('an inherited deadline shortens the budget below the feature default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { adapter } = fakeAdapter(() => new Promise<ProviderOutcome>(() => {}));
    let settled = false;
    const pending = client({ OPENAI_API_KEY: 'k' }, adapter)
      .generate({ ...REQ, deadlineAt: Date.now() + 500 })
      .then((r) => {
        settled = true;
        return r;
      });
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const result = await pending;
    expect(!result.ok && result.error.category).toBe('timeout');
  });

  it('reports the deadline it ran under, for a follow-up attempt to inherit', async () => {
    const { adapter } = fakeAdapter(async () => ({ ok: false, category: 'response_format_rejected', requestChars: 1 }));
    const before = Date.now();
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate(REQ);
    expect(result.meta.deadlineAt).toBeGreaterThanOrEqual(before + 45_000);
    expect(result.meta.deadlineAt).toBeLessThanOrEqual(Date.now() + 45_000);
  });
});

describe('cancellation race', () => {
  it('a completion that arrives after the caller cancelled is reported as cancelled', async () => {
    const controller = new AbortController();
    const { adapter } = fakeAdapter(async (call) => {
      // The provider finishes, but only after the caller has gone (an
      // adapter that ignores its signal; the race can't pre-empt it in
      // the same tick).
      controller.abort();
      expect(call.signal.aborted).toBe(true);
      return ok('LATE');
    });
    const result = await client({ OPENAI_API_KEY: 'k' }, adapter).generate({
      ...REQ,
      signal: controller.signal
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.category).toBe('cancelled');
  });
});
