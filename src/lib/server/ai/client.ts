/**
 * The one way server code calls an AI model.
 *
 *   const ai = createAiClient(platform);
 *   const unavailable = ai.check('cheffy-chat');   // config + credential, no network
 *   const result = await ai.generate({ feature: 'cheffy-chat', messages, maxOutputTokens: 2048 });
 *   if (!result.ok) { ...map result.error.category to the route's existing response... }
 *
 * Guarantees, for every call:
 *   - Explicit routing. The feature's configured provider is used, or
 *     the call fails. There is no fallback provider, so a request can
 *     never be silently re-routed to one with weaker privacy.
 *   - At most one provider request. No retries: a retry is a second bill,
 *     and for trial/credit features a second charge.
 *   - A timeout, always (feature default, env override, or per call).
 *   - Caller cancellation via `signal`.
 *   - Never throws for provider trouble: failures come back as
 *     `{ ok: false, error: AiError }` with a normalized category, so a
 *     route's catch-all can't turn an upstream failure into a leaked
 *     message or an accidental success path.
 *   - A reply the provider stopped early is marked in `meta.cutOff`. It is
 *     still `ok: true`; the feature decides what a partial reply is worth.
 *   - One privacy-safe log line (see privacy.ts). The client logs nothing
 *     else, and holds nothing content-bearing in its errors.
 */

import { AiError, type AiErrorCategory } from './errors';
import {
  aiEnvReader,
  resolveFeatureConfig,
  type AiEnvReader,
  type AiFeatureConfig,
  type AiPlatformLike
} from './config';
import { logAiCall } from './privacy';
import { createOpenAiAdapter } from './providers/openai';
import type {
  AiCallMeta,
  AiFeature,
  AiProviderAdapter,
  AiProviderId,
  AiRequest,
  AiResult,
  ProviderOutcome
} from './types';

export interface AiClient {
  /**
   * Can this feature run right now? `null` if yes; otherwise the
   * `disabled` / `not_configured` error the call would fail with. Lets a
   * route keep answering "unavailable" before it reads the body, as the
   * routes always did for a missing OPENAI_API_KEY.
   */
  check(feature: AiFeature): AiError | null;
  generate(request: AiRequest): Promise<AiResult>;
}

export interface AiClientOptions {
  /** Replace the env reader (tests). */
  read?: AiEnvReader;
  /** Replace the provider registry (tests, future providers). */
  providers?: Partial<Record<AiProviderId, AiProviderAdapter>>;
  /** Clock (tests). */
  now?: () => number;
}

function defaultProviders(): Record<AiProviderId, AiProviderAdapter> {
  return { openai: createOpenAiAdapter() };
}

type Prepared =
  | { ok: true; config: AiFeatureConfig; adapter: AiProviderAdapter; credential: string }
  | { ok: false; error: AiError; config?: AiFeatureConfig };

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

export function createAiClient(platform?: AiPlatformLike, options: AiClientOptions = {}): AiClient {
  const read = options.read ?? aiEnvReader(platform);
  const providers = options.providers ?? defaultProviders();
  const now = options.now ?? (() => Date.now());

  function prepare(feature: AiFeature): Prepared {
    const resolved = resolveFeatureConfig(feature, read);
    if (!resolved.ok) {
      if (resolved.invalidKey) {
        // The key NAME is configuration, not content; safe to surface.
        console.error(`[ai] invalid configuration feature=${feature} key=${resolved.invalidKey}`);
      }
      return { ok: false, error: new AiError(resolved.category, { feature }) };
    }
    const { config } = resolved;
    const adapter = providers[config.provider];
    if (!adapter) {
      return {
        ok: false,
        config,
        error: new AiError('not_configured', { feature, provider: config.provider })
      };
    }
    const credential = read(adapter.credentialEnv);
    if (!credential) {
      return {
        ok: false,
        config,
        error: new AiError('not_configured', { feature, provider: config.provider })
      };
    }
    return { ok: true, config, adapter, credential };
  }

  function fail(
    category: AiErrorCategory,
    meta: AiCallMeta,
    outcome?: Partial<ProviderOutcome>
  ): AiResult {
    const full: AiCallMeta = {
      ...meta,
      httpStatus: outcome?.httpStatus,
      ttfbMs: outcome?.ttfbMs,
      requestChars: outcome?.requestChars,
      ...(outcome?.cutOff ? { cutOff: outcome.cutOff } : {})
    };
    logAiCall({ ...full, outcome: category });
    return {
      ok: false,
      error: new AiError(category, {
        feature: meta.feature,
        provider: meta.provider,
        httpStatus: outcome?.httpStatus
      }),
      meta: full
    };
  }

  return {
    check(feature) {
      const prepared = prepare(feature);
      return prepared.ok ? null : prepared.error;
    },

    async generate(request) {
      const requestId = newRequestId();
      const started = now();
      const prepared = prepare(request.feature);
      const baseMeta = (): AiCallMeta => ({
        requestId,
        feature: request.feature,
        provider: prepared.config?.provider,
        model: prepared.config?.model,
        maxOutputTokens: request.maxOutputTokens,
        durationMs: now() - started
      });

      if (!prepared.ok) return fail(prepared.error.category, baseMeta());

      if (
        !Array.isArray(request.messages) ||
        request.messages.length === 0 ||
        !Number.isInteger(request.maxOutputTokens) ||
        request.maxOutputTokens <= 0
      ) {
        return fail('invalid_request', baseMeta());
      }

      if (request.signal?.aborted) return fail('cancelled', baseMeta());

      // One absolute deadline per logical request. A follow-up attempt
      // inherits the first attempt's deadline instead of a fresh budget.
      const ownDeadline = started + (request.timeoutMs ?? prepared.config.timeoutMs);
      const deadlineAt =
        typeof request.deadlineAt === 'number' ? Math.min(request.deadlineAt, ownDeadline) : ownDeadline;
      const timeoutMs = deadlineAt - now();
      const withDeadline = (): AiCallMeta => ({ ...baseMeta(), deadlineAt });
      if (timeoutMs <= 0) return fail('timeout', withDeadline());

      const controller = new AbortController();
      let timedOut = false;
      let rejectAbort: (reason: unknown) => void = () => {};
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = reject;
      });
      // Never let the race's losing side surface as an unhandled rejection.
      aborted.catch(() => {});

      const abort = () => {
        controller.abort();
        rejectAbort(new Error('aborted'));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        abort();
      }, timeoutMs);
      const onCallerAbort = () => abort();
      request.signal?.addEventListener('abort', onCallerAbort, { once: true });

      let outcome: ProviderOutcome;
      try {
        // Raced against the abort so a provider implementation that
        // ignores its signal still cannot hold the request open past the
        // deadline.
        outcome = await Promise.race([
          prepared.adapter.send({
            model: prepared.config.model,
            messages: request.messages,
            maxOutputTokens: request.maxOutputTokens,
            temperature: request.temperature,
            responseFormat: request.responseFormat,
            credential: prepared.credential,
            signal: controller.signal
          }),
          aborted
        ]);
      } catch {
        outcome = { ok: false, category: 'network', requestChars: 0 };
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onCallerAbort);
      }

      // Timed out, or the caller cancelled. A completion that arrives after
      // the caller cancelled is still a cancellation: the caller has gone,
      // so the route must not treat it as a success (and must not charge).
      if (timedOut) return fail('timeout', withDeadline(), outcome);
      if (request.signal?.aborted || controller.signal.aborted) {
        return fail('cancelled', withDeadline(), outcome);
      }
      if (!outcome.ok) return fail(outcome.category, withDeadline(), outcome);

      const meta: AiCallMeta = {
        ...withDeadline(),
        httpStatus: outcome.httpStatus,
        ttfbMs: outcome.ttfbMs,
        requestChars: outcome.requestChars,
        ...(outcome.cutOff ? { cutOff: outcome.cutOff } : {})
      };
      logAiCall({
        ...meta,
        outcome: 'ok',
        inputTokens: outcome.usage?.inputTokens,
        outputTokens: outcome.usage?.outputTokens,
        totalTokens: outcome.usage?.totalTokens
      });
      return { ok: true, text: outcome.text, usage: outcome.usage, meta };
    }
  };
}
