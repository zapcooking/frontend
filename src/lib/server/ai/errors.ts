/**
 * Normalized AI errors.
 *
 * An `AiError` carries a category, never content. Its `message` is built
 * from the category alone, and it holds no reference to the request, the
 * response, or the provider's error body — so `console.error(err)`,
 * `String(err)` and `JSON.stringify(err)` cannot leak a prompt, an image,
 * a URL or upstream text, however a caller ends up logging it.
 */

import type { AiFeature, AiProviderId } from './types';

export type AiErrorCategory =
  /** No credential, unknown provider, or an invalid override. */
  | 'not_configured'
  /** Switched off by AI_DISABLED / AI_<FEATURE>_DISABLED. */
  | 'disabled'
  | 'timeout'
  /** The caller's AbortSignal fired. */
  | 'cancelled'
  | 'rate_limited'
  /** The provider rejected our credential. */
  | 'auth'
  /** The provider rejected the request shape (HTTP 400/404/422). */
  | 'invalid_request'
  /**
   * The provider explicitly rejected the requested structured-output
   * format (the JSON schema / response_format), and nothing else. The
   * only failure a caller may answer with a simpler format retry.
   */
  | 'response_format_rejected'
  /** The provider could not fetch or decode the image. */
  | 'image_unreadable'
  /** Provider 5xx or an unreadable success body. */
  | 'upstream'
  /** The request never reached the provider (DNS, TLS, reset). */
  | 'network'
  /** The provider answered without a text completion. */
  | 'empty_response'
  /** The completion was not the JSON the caller asked for. */
  | 'invalid_output';

export class AiError extends Error {
  readonly category: AiErrorCategory;
  readonly feature: AiFeature;
  readonly provider?: AiProviderId;
  readonly httpStatus?: number;

  constructor(
    category: AiErrorCategory,
    info: { feature: AiFeature; provider?: AiProviderId; httpStatus?: number }
  ) {
    super(`AI request failed (${category})`);
    this.name = 'AiError';
    this.category = category;
    this.feature = info.feature;
    this.provider = info.provider;
    this.httpStatus = info.httpStatus;
  }

  toJSON() {
    return {
      name: this.name,
      category: this.category,
      feature: this.feature,
      provider: this.provider,
      httpStatus: this.httpStatus
    };
  }
}

export function isAiError(value: unknown): value is AiError {
  return value instanceof AiError;
}
