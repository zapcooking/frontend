/**
 * Per-feature AI configuration: which provider, which model, how long
 * to wait, and whether the feature is switched off.
 *
 * The defaults below are the production values that used to be
 * hard-coded in each route. Changing a model is now one line here, or
 * one env var, instead of an edit in every route.
 *
 * Env overrides (all optional; read from the Cloudflare runtime binding
 * first, then `$env/dynamic/private`, the same precedence the routes
 * always used for OPENAI_API_KEY):
 *
 *   AI_DISABLED=true|false            every AI feature off / no-op
 *   AI_<FEATURE>_DISABLED=true|false  one feature off / no-op
 *     (only `true` or `false`, case-insensitive; any other non-empty
 *     value is a configuration error and fails closed)
 *   AI_<FEATURE>_MODEL=<model id>     model override
 *   AI_<FEATURE>_PROVIDER=<provider>  provider override (only "openai" exists)
 *   AI_<FEATURE>_TIMEOUT_MS=<ms>      timeout override, 1000–300000
 *
 * where <FEATURE> is the feature id upper-cased with dashes as
 * underscores: CHEFFY_CHAT, MEAL_PLAN, PANTRY_SCAN, PHOTO_ASK,
 * NOTE_REVIEW, RECIPE_EXTRACT, COOKBOOK_INTRO, NOURISH_SCORE,
 * NOURISH_SCAN.
 *
 * An override that does not parse FAILS CLOSED (`not_configured`). A
 * typo must never quietly send traffic somewhere other than where the
 * operator meant it to go, and there is no fallback provider to try.
 */

import { env as privateEnv } from '$env/dynamic/private';
import { AI_PROVIDERS, type AiFeature, type AiProviderId } from './types';

/** Model ids used in production today. Unchanged by Phase 1. */
export const OPENAI_CHAT_MODEL = 'gpt-4.1-mini';
export const OPENAI_VISION_MODEL = 'gpt-4o-mini';

export interface AiFeatureConfig {
  feature: AiFeature;
  provider: AiProviderId;
  model: string;
  timeoutMs: number;
}

type FeatureDefaults = Omit<AiFeatureConfig, 'feature'>;

/**
 * Production defaults. `timeoutMs` for cheffy-chat is the 45s the route
 * always had; the others had no timeout before Phase 1 and get a ceiling
 * sized to their output limit (the 4k-token pipelines get the most room).
 */
export const AI_FEATURE_DEFAULTS: Record<AiFeature, FeatureDefaults> = {
  'cheffy-chat': { provider: 'openai', model: OPENAI_CHAT_MODEL, timeoutMs: 45_000 },
  'meal-plan': { provider: 'openai', model: OPENAI_CHAT_MODEL, timeoutMs: 60_000 },
  'pantry-scan': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 60_000 },
  'photo-ask': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 60_000 },
  'note-review': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 60_000 },
  'recipe-extract': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 90_000 },
  'cookbook-intro': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 30_000 },
  'nourish-score': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 90_000 },
  'nourish-scan': { provider: 'openai', model: OPENAI_VISION_MODEL, timeoutMs: 60_000 }
};

export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 300_000;

// Conservative: real model ids are short and boring. Anything else is a
// misconfiguration, not a model.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

/** Reads one env value: runtime binding first, then the SvelteKit env. */
export type AiEnvReader = (key: string) => string | undefined;

/** Anything shaped like SvelteKit's `platform` (or null in tests/dev). */
export type AiPlatformLike = { env?: object } | null | undefined;

export function aiEnvReader(platform: AiPlatformLike): AiEnvReader {
  const bound = (platform?.env ?? {}) as Record<string, unknown>;
  return (key) => {
    const fromBinding = bound[key];
    if (typeof fromBinding === 'string' && fromBinding) return fromBinding;
    const fromEnv = privateEnv[key];
    return typeof fromEnv === 'string' && fromEnv ? fromEnv : undefined;
  };
}

export function featureEnvKey(feature: AiFeature, suffix: string): string {
  return `AI_${feature.toUpperCase().replace(/-/g, '_')}_${suffix}`;
}

/**
 * A disable switch: unset/empty → not disabled; `true` / `false`
 * (case-insensitive) → as written; anything else → invalid. An operator
 * who typed `yes`, `1` or `off` meant *something*, and guessing which
 * could leave a feature on that they meant to switch off.
 */
function readSwitch(value: string | undefined): 'on' | 'off' | 'invalid' {
  const v = value?.trim().toLowerCase();
  if (!v || v === 'false') return 'off';
  if (v === 'true') return 'on';
  return 'invalid';
}

export type ConfigResolution =
  | { ok: true; config: AiFeatureConfig }
  | { ok: false; category: 'disabled' | 'not_configured'; invalidKey?: string };

/**
 * Resolve one feature's configuration. Pure apart from reading env; no
 * network, no credential check (the client does that, per provider).
 */
export function resolveFeatureConfig(feature: AiFeature, read: AiEnvReader): ConfigResolution {
  const defaults = AI_FEATURE_DEFAULTS[feature];
  if (!defaults) return { ok: false, category: 'not_configured' };

  for (const key of ['AI_DISABLED', featureEnvKey(feature, 'DISABLED')]) {
    const state = readSwitch(read(key));
    if (state === 'invalid') return { ok: false, category: 'not_configured', invalidKey: key };
    if (state === 'on') return { ok: false, category: 'disabled' };
  }

  let provider = defaults.provider;
  const providerKey = featureEnvKey(feature, 'PROVIDER');
  const providerOverride = read(providerKey)?.trim();
  if (providerOverride) {
    if (!(AI_PROVIDERS as readonly string[]).includes(providerOverride)) {
      return { ok: false, category: 'not_configured', invalidKey: providerKey };
    }
    provider = providerOverride as AiProviderId;
  }

  let model = defaults.model;
  const modelKey = featureEnvKey(feature, 'MODEL');
  const modelOverride = read(modelKey)?.trim();
  if (modelOverride) {
    if (!MODEL_ID_RE.test(modelOverride)) {
      return { ok: false, category: 'not_configured', invalidKey: modelKey };
    }
    model = modelOverride;
  }

  let timeoutMs = defaults.timeoutMs;
  const timeoutKey = featureEnvKey(feature, 'TIMEOUT_MS');
  const timeoutOverride = read(timeoutKey)?.trim();
  if (timeoutOverride) {
    const parsed = Number(timeoutOverride);
    if (
      !/^\d+$/.test(timeoutOverride) ||
      !Number.isSafeInteger(parsed) ||
      parsed < MIN_TIMEOUT_MS ||
      parsed > MAX_TIMEOUT_MS
    ) {
      return { ok: false, category: 'not_configured', invalidKey: timeoutKey };
    }
    timeoutMs = parsed;
  }

  return { ok: true, config: { feature, provider, model, timeoutMs } };
}
