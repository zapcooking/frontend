/**
 * Structured (JSON) output helpers.
 *
 * `generateJson` = `generate` + parse + optional validation, with every
 * failure normalized to `invalid_output`. Validation problems are
 * reported by path and rule only, never by value, so they are safe to
 * log or return to a caller.
 */

import { AiError } from './errors';
import { logAiCall } from './privacy';
import type { AiClient } from './client';
import type { AiCallMeta, AiRequest, AiUsage } from './types';

/**
 * Remove markdown code fences. Exactly the stripping the recipe-extract
 * and Nourish pipelines always did, kept byte-for-byte so their parse
 * behavior does not move.
 */
export function stripCodeFences(text: string): string {
  return text
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();
}

export function parseJsonText(
  text: string,
  opts: { stripFences?: boolean } = {}
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(opts.stripFences ? stripCodeFences(text) : text) };
  } catch {
    return { ok: false };
  }
}

// ─── JSON Schema (subset) ───────────────────────────────────
//
// Enough of JSON Schema to check what we ask providers for: type, enum,
// properties, required, additionalProperties:false, items. Not a general
// validator; unknown keywords are ignored.

export type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  [key: string]: unknown;
};

export interface SchemaIssue {
  /** e.g. `$.meals[2].day` — schema keys and indices only. */
  path: string;
  rule: 'type' | 'enum' | 'required' | 'additionalProperties';
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

export function validateJsonSchema(value: unknown, schema: JsonSchema, path = '$'): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      return [{ path, rule: 'type' }];
    }
  }
  if (schema.enum && !schema.enum.some((allowed) => allowed === value)) {
    issues.push({ path, rule: 'enum' });
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in obj)) issues.push({ path: `${path}.${key}`, rule: 'required' });
    }
    const props = schema.properties ?? {};
    for (const [key, child] of Object.entries(props)) {
      if (key in obj) issues.push(...validateJsonSchema(obj[key], child, `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      // The offending key came from the model; report the container only.
      if (Object.keys(obj).some((key) => !(key in props))) {
        issues.push({ path, rule: 'additionalProperties' });
      }
    }
  }
  if (typeOf(value) === 'array' && schema.items) {
    (value as unknown[]).forEach((item, i) => {
      issues.push(...validateJsonSchema(item, schema.items as JsonSchema, `${path}[${i}]`));
    });
  }
  return issues;
}

// ─── generateJson ───────────────────────────────────────────

export type AiJsonResult =
  | { ok: true; value: unknown; text: string; usage?: AiUsage; meta: AiCallMeta }
  | { ok: false; error: AiError; meta: AiCallMeta; issues?: SchemaIssue[] };

export async function generateJson(
  client: AiClient,
  request: AiRequest,
  opts: { stripFences?: boolean; schema?: JsonSchema } = {}
): Promise<AiJsonResult> {
  const result = await client.generate(request);
  if (!result.ok) return result;

  const invalid = (
    category: 'invalid_output' | 'empty_response',
    issues?: SchemaIssue[]
  ): AiJsonResult => {
    // Second line for the same request id: the call succeeded, its
    // output did not. Lets structured-output validity be counted from
    // logs without logging the output.
    logAiCall({ ...result.meta, outcome: category });
    return {
      ok: false,
      error: new AiError(category, {
        feature: request.feature,
        provider: result.meta.provider,
        httpStatus: result.meta.httpStatus
      }),
      meta: result.meta,
      issues
    };
  };

  // An empty completion is "nothing came back", not "bad JSON" — the
  // routes have always answered those two differently.
  if (result.text === '') return invalid('empty_response');
  const parsed = parseJsonText(result.text, { stripFences: opts.stripFences });
  if (!parsed.ok) return invalid('invalid_output');
  if (opts.schema) {
    const issues = validateJsonSchema(parsed.value, opts.schema);
    if (issues.length) return invalid('invalid_output', issues);
  }
  return { ok: true, value: parsed.value, text: result.text, usage: result.usage, meta: result.meta };
}
