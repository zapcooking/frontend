/**
 * Server-only AI entry point. Lives under `$lib/server`, so SvelteKit
 * refuses to bundle it (or the provider credential it reads) into client
 * code. See docs/ai/architecture.md.
 */

export { createAiClient, type AiClient, type AiClientOptions } from './client';
export { AiError, isAiError, type AiErrorCategory } from './errors';
export {
  AI_FEATURE_DEFAULTS,
  OPENAI_CHAT_MODEL,
  OPENAI_VISION_MODEL,
  resolveFeatureConfig,
  aiEnvReader,
  featureEnvKey,
  type AiFeatureConfig
} from './config';
export {
  generateJson,
  parseJsonText,
  stripCodeFences,
  validateJsonSchema,
  type JsonSchema,
  type SchemaIssue
} from './json';
export { safeErrorSummary, formatAiLogLine } from './privacy';
export type {
  AiFeature,
  AiMessage,
  AiContentPart,
  AiCutOff,
  AiRequest,
  AiResult,
  AiUsage,
  AiResponseFormat,
  AiProviderAdapter
} from './types';
