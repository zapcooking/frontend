import { describe, it, expect, vi } from 'vitest';
import {
  OPENAI_CHAT_COMPLETIONS_URL,
  buildOpenAiBody,
  classifyOpenAiError,
  createOpenAiAdapter
} from './openai';
import type { ProviderCall } from '../types';

const call = (patch: Partial<ProviderCall> = {}): ProviderCall => ({
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 500,
  temperature: 0.3,
  credential: 'sk-test',
  signal: new AbortController().signal,
  ...patch
});

describe('request body (wire compatibility with the pre-Phase-1 routes)', () => {
  it('text call', () => {
    expect(JSON.parse(buildOpenAiBody(call()))).toEqual({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 500,
      temperature: 0.3
    });
  });

  it('image parts become image_url, detail only when given', () => {
    const body = JSON.parse(
      buildOpenAiBody(
        call({
          messages: [
            { role: 'system', content: 'sys' },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'what is this' },
                { type: 'image', url: 'data:image/png;base64,AAA', detail: 'low' },
                { type: 'image', url: 'https://img.example/x.jpg' }
              ]
            }
          ]
        })
      )
    );
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'what is this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA', detail: 'low' } },
      { type: 'image_url', image_url: { url: 'https://img.example/x.jpg' } }
    ]);
  });

  it('json_schema maps to OpenAI response_format', () => {
    const body = JSON.parse(
      buildOpenAiBody(
        call({
          responseFormat: { type: 'json_schema', name: 'plan', strict: true, schema: { type: 'object' } }
        })
      )
    );
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'plan', strict: true, schema: { type: 'object' } }
    });
  });

  it('json_object and text formats', () => {
    expect(
      JSON.parse(buildOpenAiBody(call({ responseFormat: { type: 'json_object' } }))).response_format
    ).toEqual({ type: 'json_object' });
    expect(
      'response_format' in JSON.parse(buildOpenAiBody(call({ responseFormat: { type: 'text' } })))
    ).toBe(false);
  });

  it('omits temperature when the caller does', () => {
    expect('temperature' in JSON.parse(buildOpenAiBody(call({ temperature: undefined })))).toBe(false);
  });
});

describe('error classification', () => {
  const table: [number | undefined, unknown, string][] = [
    [400, { error: { code: 'invalid_image_format', message: 'x' } }, 'image_unreadable'],
    [400, { error: { message: 'Error while downloading https://private.example/a.jpg' } }, 'image_unreadable'],
    [400, { error: { message: 'Invalid image data' } }, 'image_unreadable'],
    // Explicit structured-output rejections (structured fields first).
    [400, { error: { message: 'Invalid schema', param: 'response_format', code: null } }, 'response_format_rejected'],
    [400, { error: { message: 'x', param: 'response_format.json_schema.schema' } }, 'response_format_rejected'],
    [400, { error: { message: 'x', code: 'invalid_json_schema' } }, 'response_format_rejected'],
    // Message fallback only when the provider sent neither param nor code.
    [400, { error: { message: "Invalid schema for response_format 'plan'" } }, 'response_format_rejected'],
    // Everything else stays invalid_request — never a retry trigger.
    [400, { error: { message: 'model gpt-x not found', param: 'model', code: 'model_not_found' } }, 'invalid_request'],
    [400, { error: { message: 'max context length (json_schema)', param: 'messages', code: 'context_length_exceeded' } }, 'invalid_request'],
    [400, { error: { message: 'context_length_exceeded with response_format', code: 'context_length_exceeded' } }, 'invalid_request'],
    [400, { error: { message: "response_format does not support temperature", param: 'temperature', code: 'unsupported_value' } }, 'invalid_request'],
    [400, { error: { message: 'Invalid schema for response_format' }, unrelated: true }, 'response_format_rejected'],
    [422, { error: { message: 'x', param: 'response_format' } }, 'invalid_request'],
    [400, { error: { message: 'bad request' } }, 'invalid_request'],
    [404, { error: { message: 'model not found' } }, 'invalid_request'],
    [401, {}, 'auth'],
    [403, null, 'auth'],
    [429, { error: { message: 'Rate limit' } }, 'rate_limited'],
    [408, null, 'timeout'],
    [500, { error: { message: 'oops' } }, 'upstream'],
    [503, 'not json', 'upstream'],
    [undefined, null, 'upstream']
  ];
  for (const [status, body, expected] of table) {
    it(`${status} ${JSON.stringify(body)} → ${expected}`, () => {
      expect(classifyOpenAiError(status, body)).toBe(expected);
    });
  }
});

describe('adapter', () => {
  it('posts once to chat completions with bearer auth and the signal', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'done' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
      })
    })) as unknown as typeof fetch;
    const c = call();
    const out = await createOpenAiAdapter(fetchImpl).send(c);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(url).toBe(OPENAI_CHAT_COMPLETIONS_URL);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer sk-test');
    expect(init.signal).toBe(c.signal);
    expect(out).toMatchObject({
      ok: true,
      text: 'done',
      httpStatus: 200,
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
    });
  });

  it('returns "" for an empty string completion (routes decide what empty means)', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '' } }] })
    })) as unknown as typeof fetch;
    expect(await createOpenAiAdapter(fetchImpl).send(call())).toMatchObject({ ok: true, text: '' });
  });

  const empties: [string, unknown][] = [
    ['no choices', { choices: [] }],
    ['null content', { choices: [{ message: { content: null } }] }],
    ['refusal object', { choices: [{ message: { refusal: 'no' } }] }]
  ];
  for (const [label, payload] of empties) {
    it(`${label} → empty_response`, async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => payload })) as unknown as typeof fetch;
      expect(await createOpenAiAdapter(fetchImpl).send(call())).toMatchObject({
        ok: false,
        category: 'empty_response'
      });
    });
  }

  it('unreadable success body → upstream', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad');
      }
    })) as unknown as typeof fetch;
    expect(await createOpenAiAdapter(fetchImpl).send(call())).toMatchObject({
      ok: false,
      category: 'upstream'
    });
  });

  it('fetch rejection → network', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await createOpenAiAdapter(fetchImpl).send(call())).toMatchObject({
      ok: false,
      category: 'network'
    });
  });

  it('never returns the provider error text', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'PROMPT-ECHO-MARKER is invalid' } })
    })) as unknown as typeof fetch;
    const out = await createOpenAiAdapter(fetchImpl).send(call());
    expect(JSON.stringify(out)).not.toContain('MARKER');
  });
});
