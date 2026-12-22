/**
 * OpenAI Chat Completions adapter.
 *
 * Builds the same request bodies the routes used to build inline
 * (`model`, `messages`, `max_tokens`, `temperature`, `response_format`),
 * so moving a route onto the client changes nothing on the wire. Luna
 * (gpt-6-luna) gets its own body shape; see `openAiModelProfile`.
 *
 * The provider's error body is read ONLY to classify the failure. Its
 * text is never returned, stored or logged — OpenAI error messages can
 * echo request content (an image URL, a fragment of the prompt).
 */

import type {
  AiContentPart,
  AiCutOff,
  AiMessage,
  AiProviderAdapter,
  AiResponseFormat,
  ProviderCall,
  ProviderOutcome
} from '../types';
import type { AiErrorCategory } from '../errors';

export const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';

type OpenAiContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } }
    >;

function toOpenAiContent(content: string | AiContentPart[]): OpenAiContent {
  if (typeof content === 'string') return content;
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text' as const, text: part.text }
      : {
          type: 'image_url' as const,
          image_url: part.detail ? { url: part.url, detail: part.detail } : { url: part.url }
        }
  );
}

function toOpenAiResponseFormat(format: AiResponseFormat | undefined): unknown {
  if (!format || format.type === 'text') return undefined;
  if (format.type === 'json_object') return { type: 'json_object' };
  return {
    type: 'json_schema',
    json_schema: {
      name: format.name,
      ...(format.strict === undefined ? {} : { strict: format.strict }),
      schema: format.schema
    }
  };
}

/**
 * How a model wants its Chat Completions body shaped.
 *
 * - `legacy` (gpt-4.1-mini, gpt-4o-mini and anything unrecognized): the
 *   exact body Phase 1 pinned — `max_tokens`, `temperature` forwarded.
 * - `luna` (gpt-6-luna and its snapshots): a reasoning model.
 *   `max_completion_tokens` (the reference deprecates `max_tokens` in its
 *   favor and counts reasoning tokens against it), `reasoning_effort:
 *   "none"` (the documented default is `medium`, which would add latency
 *   and hidden reasoning tokens to every call), and NO sampling
 *   parameters. OpenAI's Luna model page and the Chat Completions
 *   reference do not state that Luna accepts `temperature` (or top_p /
 *   penalties), with or without `reasoning_effort: "none"`; third-party
 *   reports conflict. A legacy route's temperature is therefore dropped,
 *   not forwarded, until a preview smoke test confirms acceptance (see
 *   docs/ai/luna.md). Flip `forwardsTemperature` only on that evidence.
 */
export interface OpenAiModelProfile {
  family: 'legacy' | 'luna';
  tokenParam: 'max_tokens' | 'max_completion_tokens';
  reasoningEffort?: 'none';
  forwardsTemperature: boolean;
}

const LEGACY_PROFILE: OpenAiModelProfile = {
  family: 'legacy',
  tokenParam: 'max_tokens',
  forwardsTemperature: true
};

const LUNA_PROFILE: OpenAiModelProfile = {
  family: 'luna',
  tokenParam: 'max_completion_tokens',
  reasoningEffort: 'none',
  forwardsTemperature: false
};

/** `gpt-6-luna`, or a dated snapshot `gpt-6-luna-YYYY-MM-DD`. */
const LUNA_MODEL_RE = /^gpt-6-luna(-\d{4}-\d{2}-\d{2})?$/;

export function openAiModelProfile(model: string): OpenAiModelProfile {
  return LUNA_MODEL_RE.test(model) ? LUNA_PROFILE : LEGACY_PROFILE;
}

export function buildOpenAiBody(call: Omit<ProviderCall, 'credential' | 'signal'>): string {
  const responseFormat = toOpenAiResponseFormat(call.responseFormat);
  const profile = openAiModelProfile(call.model);
  const forwardTemperature = profile.forwardsTemperature && call.temperature !== undefined;
  // Key order matches the Phase 1 body for legacy models (pinned by tests).
  return JSON.stringify({
    model: call.model,
    messages: call.messages.map((m: AiMessage) => ({
      role: m.role,
      content: toOpenAiContent(m.content)
    })),
    [profile.tokenParam]: call.maxOutputTokens,
    ...(profile.reasoningEffort ? { reasoning_effort: profile.reasoningEffort } : {}),
    ...(forwardTemperature ? { temperature: call.temperature } : {}),
    ...(responseFormat === undefined ? {} : { response_format: responseFormat })
  });
}

// The image-failure signal the note-review and ask-photo routes already
// relied on, moved here unchanged.
const IMAGE_ERROR_MESSAGE_RE = /downloading|image_url|unsupported image|invalid image/i;

// Structured codes OpenAI uses for a schema / response_format rejection.
const RESPONSE_FORMAT_CODES = new Set([
  'invalid_json_schema',
  'invalid_schema',
  'json_schema_invalid',
  'response_format_unsupported',
  'unsupported_response_format'
]);

/**
 * Is this 400 an explicit rejection of the requested output format, and
 * only that? Decided from the structured `param` / `code` fields. The
 * message is consulted only when the provider sent neither, and then
 * only for an unambiguous `response_format` / `json_schema` mention.
 * An error that names any OTHER parameter (model, messages, temperature,
 * max_tokens…) is never a format rejection, whatever its message says.
 */
function isResponseFormatRejection(code: string, param: string, message: string): boolean {
  if (param) return param === 'response_format' || param.startsWith('response_format.');
  if (code) return RESPONSE_FORMAT_CODES.has(code);
  return /\b(response_format|json_schema)\b/.test(message);
}

/** Map a non-2xx response to a category. Reads, never retains, the body. */
export function classifyOpenAiError(status: number | undefined, body: unknown): AiErrorCategory {
  const err = (body as { error?: { code?: unknown; message?: unknown; param?: unknown } } | null)
    ?.error;
  const code = typeof err?.code === 'string' ? err.code : '';
  const message = typeof err?.message === 'string' ? err.message : '';
  const param = typeof err?.param === 'string' ? err.param : '';
  if (code.includes('image') || IMAGE_ERROR_MESSAGE_RE.test(message)) return 'image_unreadable';
  if (status === 400 && isResponseFormatRejection(code, param, message)) {
    return 'response_format_rejected';
  }
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408) return 'timeout';
  if (status === 400 || status === 404 || status === 422) return 'invalid_request';
  return 'upstream';
}

/**
 * Did the provider stop before the reply was finished? Only the two
 * documented early stops count. A missing or unknown `finish_reason` is
 * not reported as a cut-off: we can't say that it was one.
 */
function cutOffFrom(finishReason: unknown): AiCutOff | undefined {
  if (finishReason === 'length') return 'length';
  if (finishReason === 'content_filter') return 'filter';
  return undefined;
}

export function createOpenAiAdapter(fetchImpl?: typeof fetch): AiProviderAdapter {
  return {
    id: 'openai',
    credentialEnv: 'OPENAI_API_KEY',
    async send(call: ProviderCall): Promise<ProviderOutcome> {
      // Resolve fetch per call so tests that stub the global see it.
      const doFetch = fetchImpl ?? fetch;
      const body = buildOpenAiBody(call);
      const requestChars = body.length;
      const started = Date.now();

      // Exactly one request. No retry here or anywhere above: a retried
      // completion is a second bill, and a retried trial or credit call
      // is a second charge.
      let response: Response;
      try {
        response = await doFetch(OPENAI_CHAT_COMPLETIONS_URL, {
          method: 'POST',
          signal: call.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${call.credential}`
          },
          body
        });
      } catch {
        // Abort vs network is decided by the client, which owns the
        // signals. Report network; the client overrides on abort.
        return { ok: false, category: 'network', requestChars };
      }
      const ttfbMs = Date.now() - started;
      const httpStatus = typeof response.status === 'number' ? response.status : undefined;

      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        return {
          ok: false,
          category: classifyOpenAiError(httpStatus, errorBody),
          httpStatus,
          ttfbMs,
          requestChars
        };
      }

      let data: any;
      try {
        data = await response.json();
      } catch {
        return { ok: false, category: 'upstream', httpStatus, ttfbMs, requestChars };
      }

      const choice = data?.choices?.[0];
      const cutOff = cutOffFrom(choice?.finish_reason);
      const content = choice?.message?.content;
      if (typeof content !== 'string') {
        return { ok: false, category: 'empty_response', cutOff, httpStatus, ttfbMs, requestChars };
      }

      const u = data?.usage;
      const usage =
        u && typeof u === 'object'
          ? {
              inputTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined,
              outputTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined,
              totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : undefined
            }
          : undefined;

      return { ok: true, text: content, cutOff, usage, httpStatus, ttfbMs, requestChars };
    }
  };
}
