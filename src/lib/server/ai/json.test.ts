import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAiClient } from './client';
import { generateJson, parseJsonText, stripCodeFences, validateJsonSchema, type JsonSchema } from './json';
import type { AiProviderAdapter, ProviderOutcome } from './types';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function clientReturning(outcome: ProviderOutcome) {
  const adapter: AiProviderAdapter = {
    id: 'openai',
    credentialEnv: 'OPENAI_API_KEY',
    send: vi.fn(async () => outcome)
  };
  return createAiClient(null, { read: (k) => (k === 'OPENAI_API_KEY' ? 'k' : undefined), providers: { openai: adapter } });
}
const text = (t: string): ProviderOutcome => ({ ok: true, text: t, requestChars: 1 });
const REQ = {
  feature: 'nourish-score' as const,
  messages: [{ role: 'system' as const, content: 'x' }],
  maxOutputTokens: 10
};

describe('stripCodeFences / parseJsonText', () => {
  it('strips ```json fences exactly like the old pipelines', () => {
    expect(stripCodeFences('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(parseJsonText('```json\n{"a":1}\n```', { stripFences: true })).toEqual({ ok: true, value: { a: 1 } });
  });
  it('does not strip unless asked (meal plan parses raw)', () => {
    expect(parseJsonText('```json\n{"a":1}\n```')).toEqual({ ok: false });
  });
  it('malformed JSON → ok:false, no throw', () => {
    expect(parseJsonText('{"a":')).toEqual({ ok: false });
  });
});

describe('validateJsonSchema', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      meals: {
        type: 'array',
        items: {
          type: 'object',
          properties: { day: { type: 'string', enum: ['mon', 'tue'] }, n: { type: 'integer' } },
          required: ['day'],
          additionalProperties: false
        }
      }
    },
    required: ['meals'],
    additionalProperties: false
  };

  it('accepts a valid document', () => {
    expect(validateJsonSchema({ meals: [{ day: 'mon', n: 2 }] }, schema)).toEqual([]);
  });

  it('reports type, enum, required and additionalProperties by path only', () => {
    const issues = validateJsonSchema(
      { meals: [{ day: 'SECRET-DAY', n: 1.5 }, { n: 1, PRIVATE_KEY: 1 }], extra: true },
      schema
    );
    for (const expected of [
      { path: '$.meals[0].day', rule: 'enum' },
      { path: '$.meals[0].n', rule: 'type' },
      { path: '$.meals[1].day', rule: 'required' },
      { path: '$.meals[1]', rule: 'additionalProperties' },
      { path: '$', rule: 'additionalProperties' }
    ]) {
      expect(issues).toContainEqual(expected);
    }
    // Values and model-chosen keys never appear in issues.
    expect(JSON.stringify(issues)).not.toMatch(/SECRET|PRIVATE/);
  });

  it('number accepts integers; type unions work', () => {
    expect(validateJsonSchema(3, { type: 'number' })).toEqual([]);
    expect(validateJsonSchema(null, { type: ['string', 'null'] })).toEqual([]);
    expect(validateJsonSchema([], { type: 'object' })).toEqual([{ path: '$', rule: 'type' }]);
  });
});

describe('generateJson', () => {
  it('parses a valid completion', async () => {
    const r = await generateJson(clientReturning(text('{"ok":true}')), REQ);
    expect(r.ok && r.value).toEqual({ ok: true });
  });

  it('malformed JSON → invalid_output', async () => {
    const r = await generateJson(clientReturning(text('Sure! Here is your JSON: {')), REQ);
    expect(!r.ok && r.error.category).toBe('invalid_output');
  });

  it('empty completion → empty_response (not invalid_output)', async () => {
    const r = await generateJson(clientReturning(text('')), REQ);
    expect(!r.ok && r.error.category).toBe('empty_response');
  });

  it('schema violation → invalid_output with issues', async () => {
    const r = await generateJson(clientReturning(text('{"a":"x"}')), REQ, {
      schema: { type: 'object', properties: { a: { type: 'integer' } } }
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.category).toBe('invalid_output');
      expect(r.issues).toEqual([{ path: '$.a', rule: 'type' }]);
    }
  });

  it('cut off part way → invalid_output, and the caller can see why', async () => {
    const r = await generateJson(
      clientReturning({ ok: true, text: '{"a":"x', cutOff: 'length', requestChars: 1 }),
      REQ
    );
    expect(!r.ok && r.error.category).toBe('invalid_output');
    expect(r.meta.cutOff).toBe('length');
  });

  it('cut off after the JSON closed → still parses, and is still marked', async () => {
    const r = await generateJson(
      clientReturning({ ok: true, text: '{"a":1}', cutOff: 'length', requestChars: 1 }),
      REQ
    );
    expect(r.ok && r.value).toEqual({ a: 1 });
    expect(r.meta.cutOff).toBe('length');
  });

  it('provider failure passes through unchanged', async () => {
    const r = await generateJson(
      clientReturning({ ok: false, category: 'timeout', requestChars: 1 }),
      REQ
    );
    expect(!r.ok && r.error.category).toBe('timeout');
  });

  it('logs the invalid output as a category, never the text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await generateJson(clientReturning(text('not json MODEL-SECRET')), REQ);
    const lines: string[] = warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines.some((l: string) => l.includes('outcome=invalid_output'))).toBe(true);
    expect(lines.join('\n')).not.toContain('MODEL-SECRET');
  });
});
