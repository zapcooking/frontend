import { describe, it, expect } from 'vitest';
import { AiError } from './errors';
import { formatAiLogLine, safeErrorSummary } from './privacy';

describe('AiError is content-free by construction', () => {
  const err = new AiError('upstream', { feature: 'cheffy-chat', provider: 'openai', httpStatus: 502 });

  it('message is derived from the category only', () => {
    expect(err.message).toBe('AI request failed (upstream)');
  });

  it('serializes to safe fields only', () => {
    expect(JSON.parse(JSON.stringify(err))).toEqual({
      name: 'AiError',
      category: 'upstream',
      feature: 'cheffy-chat',
      provider: 'openai',
      httpStatus: 502
    });
  });

  it('has no other own properties a logger could walk into', () => {
    expect(Object.keys(err).sort()).toEqual(['category', 'feature', 'httpStatus', 'name', 'provider']);
  });
});

describe('safeErrorSummary', () => {
  it('drops the message of ordinary errors (JSON.parse quotes its input)', () => {
    let caught: unknown;
    try {
      JSON.parse('PANTRY-MARKER eggs, milk');
    } catch (e) {
      caught = e;
    }
    expect(String(caught)).toContain('PANTRY-MAR'); // V8 quotes the input: why this matters
    expect(safeErrorSummary(caught)).toBe('SyntaxError');
  });

  it('keeps only the category for AiError', () => {
    expect(safeErrorSummary(new AiError('timeout', { feature: 'meal-plan' }))).toBe('AiError(timeout)');
    expect(safeErrorSummary(new AiError('upstream', { feature: 'meal-plan', httpStatus: 503 }))).toBe(
      'AiError(upstream http=503)'
    );
  });

  it('clamps hostile error names', () => {
    const e = new Error('x');
    e.name = 'npub1 SECRET name with spaces';
    expect(safeErrorSummary(e)).toBe('Error');
  });

  it('non-errors report their type only', () => {
    expect(safeErrorSummary('nsec1-PRIVATE')).toBe('string');
    expect(safeErrorSummary({ prompt: 'secret' })).toBe('object');
  });
});

describe('formatAiLogLine', () => {
  it('emits allow-listed fields in a fixed order and skips missing ones', () => {
    expect(
      formatAiLogLine({
        requestId: 'r1',
        feature: 'pantry-scan',
        provider: 'openai',
        model: 'gpt-4o-mini',
        outcome: 'ok',
        durationMs: 12.6,
        inputTokens: 100
      })
    ).toBe('[ai] id=r1 feature=pantry-scan provider=openai model=gpt-4o-mini outcome=ok ms=13 tokens_in=100');
  });

  it('cannot carry extra fields', () => {
    const line = formatAiLogLine({
      requestId: 'r1',
      feature: 'pantry-scan',
      outcome: 'timeout',
      durationMs: 1,
      // @ts-expect-error — not an allowed field
      prompt: 'SECRET'
    });
    expect(line).not.toContain('SECRET');
  });
});
