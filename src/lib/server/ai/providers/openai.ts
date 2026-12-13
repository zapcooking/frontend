/**
 * OpenAI Chat Completions adapter.
 *
 * Builds the same request bodies the routes used to build inline
 * (`model`, `messages`, `max_tokens`, `temperature`, `response_format`),
 * so moving a route onto the client changes nothing on the wire.
 *
 * The provider's error body is read ONLY to classify the failure. Its
 * text is never returned, stored or logged — OpenAI error messages can
 * echo request content (an image URL, a fragment of the prompt).
 */

import type {
  AiContentPart,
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

export function buildOpenAiBody(call: Omit<ProviderCall, 'credential' | 'signal'>): string {
  const responseFormat = toOpenAiResponseFormat(call.responseFormat);
  return JSON.stringify({
    model: call.model,
    messages: call.messages.map((m: AiMessage) => ({
      role: m.role,
      content: toOpenAiContent(m.content)
    })),
    max_tokens: call.maxOutputTokens,
    ...(call.temperature === undefined ? {} : { temperature: call.temperature }),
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

      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        return { ok: false, category: 'empty_response', httpStatus, ttfbMs, requestChars };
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

      return { ok: true, text: content, usage, httpStatus, ttfbMs, requestChars };
    }
  };
}
