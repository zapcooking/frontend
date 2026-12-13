import { describe, it, expect, afterEach } from 'vitest';
import { env } from '$env/dynamic/private';
import {
  AI_FEATURE_DEFAULTS,
  aiEnvReader,
  featureEnvKey,
  resolveFeatureConfig,
  type AiEnvReader
} from './config';
import { AI_FEATURES, type AiFeature } from './types';

const reader =
  (values: Record<string, string>): AiEnvReader =>
  (key) =>
    values[key];

describe('default model selection', () => {
  // The production defaults Phase 1 must not change.
  const expected: Record<AiFeature, string> = {
    'cheffy-chat': 'gpt-4.1-mini',
    'meal-plan': 'gpt-4.1-mini',
    'pantry-scan': 'gpt-4o-mini',
    'photo-ask': 'gpt-4o-mini',
    'note-review': 'gpt-4o-mini',
    'recipe-extract': 'gpt-4o-mini',
    'cookbook-intro': 'gpt-4o-mini',
    'nourish-score': 'gpt-4o-mini',
    'nourish-scan': 'gpt-4o-mini'
  };

  for (const feature of AI_FEATURES) {
    it(`${feature} → openai / ${expected[feature]}`, () => {
      const r = resolveFeatureConfig(feature, reader({}));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.config.provider).toBe('openai');
      expect(r.config.model).toBe(expected[feature]);
    });
  }

  it('covers every feature, and only known features', () => {
    expect(Object.keys(AI_FEATURE_DEFAULTS).sort()).toEqual([...AI_FEATURES].sort());
  });

  it('keeps Cheffy chat on its historical 45s timeout', () => {
    expect(AI_FEATURE_DEFAULTS['cheffy-chat'].timeoutMs).toBe(45_000);
  });
});

describe('env key naming', () => {
  it('upper-snakes the feature id', () => {
    expect(featureEnvKey('cheffy-chat', 'MODEL')).toBe('AI_CHEFFY_CHAT_MODEL');
    expect(featureEnvKey('nourish-score', 'DISABLED')).toBe('AI_NOURISH_SCORE_DISABLED');
  });
});

describe('configuration overrides', () => {
  it('overrides one feature model without touching the others', () => {
    const read = reader({ AI_MEAL_PLAN_MODEL: 'gpt-4.1' });
    const plan = resolveFeatureConfig('meal-plan', read);
    const chat = resolveFeatureConfig('cheffy-chat', read);
    expect(plan.ok && plan.config.model).toBe('gpt-4.1');
    expect(chat.ok && chat.config.model).toBe('gpt-4.1-mini');
  });

  it('overrides the timeout within bounds', () => {
    const r = resolveFeatureConfig('pantry-scan', reader({ AI_PANTRY_SCAN_TIMEOUT_MS: '5000' }));
    expect(r.ok && r.config.timeoutMs).toBe(5000);
  });

  it('accepts an explicit provider that exists', () => {
    const r = resolveFeatureConfig('photo-ask', reader({ AI_PHOTO_ASK_PROVIDER: 'openai' }));
    expect(r.ok && r.config.provider).toBe('openai');
  });

  const invalid: [string, string][] = [
    ['AI_NOTE_REVIEW_PROVIDER', 'tinfoil'],
    ['AI_NOTE_REVIEW_PROVIDER', 'local'],
    ['AI_NOTE_REVIEW_MODEL', 'gpt 4o; rm -rf'],
    ['AI_NOTE_REVIEW_MODEL', 'x'.repeat(200)],
    ['AI_NOTE_REVIEW_TIMEOUT_MS', 'soon'],
    ['AI_NOTE_REVIEW_TIMEOUT_MS', '10'],
    ['AI_NOTE_REVIEW_TIMEOUT_MS', '9999999'],
    ['AI_NOTE_REVIEW_TIMEOUT_MS', '1.5e4']
  ];
  for (const [key, value] of invalid) {
    it(`fails closed on an invalid ${key} (${value.slice(0, 20)})`, () => {
      const r = resolveFeatureConfig('note-review', reader({ [key]: value }));
      expect(r).toEqual({ ok: false, category: 'not_configured', invalidKey: key });
    });
  }
});

describe('disable switches', () => {
  it('disables a single feature', () => {
    const read = reader({ AI_COOKBOOK_INTRO_DISABLED: 'true' });
    expect(resolveFeatureConfig('cookbook-intro', read)).toEqual({
      ok: false,
      category: 'disabled'
    });
    expect(resolveFeatureConfig('cheffy-chat', read).ok).toBe(true);
  });

  it('disables everything with AI_DISABLED', () => {
    const read = reader({ AI_DISABLED: 'TRUE' });
    for (const feature of AI_FEATURES) {
      expect(resolveFeatureConfig(feature, read)).toEqual({ ok: false, category: 'disabled' });
    }
  });

  it('"false" (any case) leaves the feature on', () => {
    for (const value of ['false', 'FALSE', ' False ']) {
      expect(resolveFeatureConfig('cheffy-chat', reader({ AI_CHEFFY_CHAT_DISABLED: value })).ok).toBe(true);
      expect(resolveFeatureConfig('cheffy-chat', reader({ AI_DISABLED: value })).ok).toBe(true);
    }
  });

  it('a malformed per-feature switch fails closed as a configuration error', () => {
    for (const value of ['yes', '1', 'off', 'disabled', 'truee']) {
      expect(resolveFeatureConfig('cheffy-chat', reader({ AI_CHEFFY_CHAT_DISABLED: value }))).toEqual({
        ok: false,
        category: 'not_configured',
        invalidKey: 'AI_CHEFFY_CHAT_DISABLED'
      });
    }
  });

  it('a malformed global switch fails every feature closed', () => {
    for (const feature of AI_FEATURES) {
      expect(resolveFeatureConfig(feature, reader({ AI_DISABLED: '1' }))).toEqual({
        ok: false,
        category: 'not_configured',
        invalidKey: 'AI_DISABLED'
      });
    }
  });

  it('timeout defaults are unchanged by the switch parsing', () => {
    const r = resolveFeatureConfig('nourish-score', reader({ AI_NOURISH_SCORE_DISABLED: 'false' }));
    expect(r.ok && r.config.timeoutMs).toBe(90_000);
  });

  it('disable wins over an invalid override (no noisy config error)', () => {
    const r = resolveFeatureConfig(
      'meal-plan',
      reader({ AI_MEAL_PLAN_DISABLED: 'true', AI_MEAL_PLAN_PROVIDER: 'nope' })
    );
    expect(r).toEqual({ ok: false, category: 'disabled' });
  });
});

describe('env precedence (Cloudflare binding, then $env/dynamic/private)', () => {
  afterEach(() => {
    delete env.OPENAI_API_KEY;
    delete env.AI_MEAL_PLAN_MODEL;
  });

  it('prefers the runtime binding', () => {
    env.OPENAI_API_KEY = 'from-env';
    const read = aiEnvReader({ env: { OPENAI_API_KEY: 'from-binding' } });
    expect(read('OPENAI_API_KEY')).toBe('from-binding');
  });

  it('falls back to $env/dynamic/private (local dev)', () => {
    env.AI_MEAL_PLAN_MODEL = 'gpt-4.1';
    const read = aiEnvReader(null);
    expect(read('AI_MEAL_PLAN_MODEL')).toBe('gpt-4.1');
  });

  it('treats an empty binding as unset, like the old `||` chains', () => {
    env.OPENAI_API_KEY = 'from-env';
    expect(aiEnvReader({ env: { OPENAI_API_KEY: '' } })('OPENAI_API_KEY')).toBe('from-env');
  });

  it('ignores non-string bindings (KV, D1 objects)', () => {
    expect(aiEnvReader({ env: { OPENAI_API_KEY: { get() {} } } })('OPENAI_API_KEY')).toBe(
      undefined
    );
  });
});
