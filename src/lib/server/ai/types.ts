/**
 * Provider-neutral types for Zap Cooking's server-side AI calls.
 *
 * Every feature route builds an `AiRequest` and hands it to the client
 * (`client.ts`). Nothing in this file names a vendor: a provider adapter
 * (`providers/*.ts`) translates these shapes to its own wire format.
 *
 * Kept deliberately small. It covers what the nine existing call sites
 * actually use — text, multi-turn messages, image input, JSON output —
 * and nothing speculative (no streaming, tools or embeddings yet).
 */

import type { AiError, AiErrorCategory } from './errors';

/**
 * Every AI feature, one id each. The id selects that feature's provider,
 * model, timeout and disable switch (see `config.ts`), and it is the only
 * feature-identifying field that ever reaches a log line.
 */
export const AI_FEATURES = [
  'cheffy-chat',
  'meal-plan',
  'pantry-scan',
  'photo-ask',
  'note-review',
  'recipe-extract',
  'cookbook-intro',
  'nourish-score',
  'nourish-scan'
] as const;

export type AiFeature = (typeof AI_FEATURES)[number];

/**
 * Providers this build can route to. One today. A new provider is a new
 * adapter plus an entry here — never an implicit fallback.
 */
export const AI_PROVIDERS = ['openai'] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];

export type AiTextPart = { type: 'text'; text: string };

/**
 * An image the model should look at. `url` is either a `data:` URL
 * (base64 the caller already holds) or an https URL the provider fetches
 * itself — our infrastructure never fetches it.
 */
export type AiImagePart = { type: 'image'; url: string; detail?: 'low' | 'high' | 'auto' };

export type AiContentPart = AiTextPart | AiImagePart;

export type AiMessage =
  | { role: 'system' | 'assistant'; content: string }
  | { role: 'user'; content: string | AiContentPart[] };

export type AiResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema';
      name: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };

export interface AiRequest {
  feature: AiFeature;
  messages: AiMessage[];
  /** Upper bound on generated tokens. Required: every call site sets one. */
  maxOutputTokens: number;
  temperature?: number;
  responseFormat?: AiResponseFormat;
  /** Overrides the feature's configured timeout for this one call. */
  timeoutMs?: number;
  /**
   * Absolute deadline (epoch ms) shared with an earlier attempt. A
   * follow-up call (e.g. meal-plan's json_object retry) passes the first
   * call's `meta.deadlineAt`, so both attempts together never exceed the
   * original budget. If it has already passed, no request is made.
   */
  deadlineAt?: number;
  /** Caller cancellation (e.g. the client disconnected). */
  signal?: AbortSignal;
}

/**
 * Why the provider stopped before the reply was finished:
 *   - `length`: it reached `maxOutputTokens`.
 *   - `filter`: the provider's content filter dropped part of it.
 */
export type AiCutOff = 'length' | 'filter';

/** Aggregate token counts, when the provider reports them. */
export interface AiUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/**
 * Operational facts about one call. Everything here is safe to log: no
 * prompt, no output, no identity.
 */
export interface AiCallMeta {
  requestId: string;
  feature: AiFeature;
  provider?: AiProviderId;
  model?: string;
  durationMs: number;
  /** The absolute deadline this call ran under (epoch ms). */
  deadlineAt?: number;
  /** Time until the provider's response headers arrived (non-streaming). */
  ttfbMs?: number;
  /** Size of the serialized provider request body, in characters. */
  requestChars?: number;
  /** The `maxOutputTokens` the route asked for: a fixed number per kind of reply. */
  maxOutputTokens?: number;
  httpStatus?: number;
  /**
   * Set only when the provider said it stopped early. The call can still
   * be `ok: true`: `text` is then the part that arrived, so a caller that
   * needs a whole reply must check this before showing or charging for it.
   */
  cutOff?: AiCutOff;
}

export type AiResult =
  | { ok: true; text: string; usage?: AiUsage; meta: AiCallMeta }
  | { ok: false; error: AiError; meta: AiCallMeta };

/**
 * What an adapter receives: a fully resolved call. The client has
 * already picked the model, checked the credential and armed the
 * timeout; the adapter only speaks its provider's protocol.
 */
export interface ProviderCall {
  model: string;
  messages: AiMessage[];
  maxOutputTokens: number;
  temperature?: number;
  responseFormat?: AiResponseFormat;
  credential: string;
  signal: AbortSignal;
}

export type ProviderOutcome =
  | {
      ok: true;
      text: string;
      usage?: AiUsage;
      /** Set when the provider stopped before the reply was finished. */
      cutOff?: AiCutOff;
      httpStatus?: number;
      ttfbMs?: number;
      requestChars: number;
    }
  | {
      ok: false;
      /** Normalized category; never a raw provider message. */
      category: AiErrorCategory;
      /** Stopped early with nothing to show for it (`empty_response`). */
      cutOff?: AiCutOff;
      httpStatus?: number;
      ttfbMs?: number;
      requestChars: number;
    };

export interface AiProviderAdapter {
  id: AiProviderId;
  /** Env var holding this provider's credential. */
  credentialEnv: string;
  send(call: ProviderCall): Promise<ProviderOutcome>;
}
