/**
 * Synthetic, route-level cases for every AI feature — shared by the
 * privacy-marker sweep, the accounting checks and the eval harness.
 *
 * Every value here is invented. Each case seeds distinctive PRIVACY
 * MARKERS into the places real users put private things (their prompt,
 * pantry, dietary exclusions, photo bytes, photo URL, their pubkey) so a
 * test can assert none of it ever reaches a log line.
 *
 * No network: tests stub `fetch`, and `providerFetch` below answers the
 * provider URL with mocked completions.
 */

import { finalizeEvent } from 'nostr-tools';
import type { AiFeature } from '../types';

export const MARK = {
  prompt: 'ZCPRIV-PROMPT-7f3a',
  pantry: 'zcpriv-pantry-7f3a',
  diet: 'zcpriv-diet-7f3a',
  // Base64-alphabet only, so it survives inside an image payload.
  image: 'ZCPRIVIMAGE7f3a',
  url: 'zcpriv-url-7f3a',
  output: 'ZCPRIV-OUTPUT-7f3a',
  upstream: 'ZCPRIV-UPSTREAM-7f3a',
  key: 'sk-ZCPRIV-KEY-7f3a',
  // A hostname a member submitted for import.
  host: 'zcpriv-host-7f3a.example',
  // A recipe identifier (d-tag) and a free-text admin reason.
  recipeId: 'zcpriv-recipe-dtag-7f3a',
  recipePubkey: '7f3b'.repeat(16),
  reason: 'ZCPRIV-ADMIN-REASON-7f3a',
  // A pubkey-shaped marker: the verified identity the mocks hand back.
  pubkey: '7f3a'.repeat(16)
} as const;

export const ALL_MARKERS: string[] = Object.values(MARK);

/** A plausible 1×1 JPEG prefix + marker, base64. */
export const SYNTHETIC_IMAGE_B64 = `/9j/4AAQSkZJRgABAQ${MARK.image}AAAQABAAD`;

/** Synthetic signed kind-30023 recipe event carrying privacy markers. */
const SYNTHETIC_RECIPE_SK = Uint8Array.from({ length: 32 }, (_, i) => i + 41);
export const SYNTHETIC_RECIPE_EVENT = finalizeEvent(
  {
    kind: 30023,
    created_at: 1700000100,
    tags: [
      ['d', MARK.recipeId],
      ['title', `Private recipe ${MARK.prompt}`],
      ['t', 'breakfast']
    ],
    content: [
      '## Details',
      '- 🍽️ Servings: 2',
      '',
      '## Ingredients',
      '- 1 cup oats',
      `- 1 tbsp ${MARK.pantry}`,
      '',
      '## Directions',
      '1. Simmer until tender.'
    ].join('\n')
  },
  SYNTHETIC_RECIPE_SK
);

/** In-memory relay WebSocket stub: answers REQ with EOSE and EVENT/AUTH with OK. */
export class MockEoseRelaySocket {
  static readonly OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    const [type, second] = JSON.parse(raw);
    if (type === 'REQ') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', second]) }));
    } else if (type === 'EVENT' || type === 'AUTH') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['OK', second.id, true, '']) }));
    }
  }
  close() {}
}

export interface FeatureCase {
  /** Unique label (a feature can have more than one case). */
  id: string;
  feature: AiFeature;
  /** Loads the route module (dynamic, so the test file's mocks apply). */
  load: () => Promise<{ POST: (event: any) => Response | Promise<Response> }>;
  url: string;
  body: () => unknown;
  /** Membership-gated by NIP-98? (Public URL import is not.) */
  nip98: boolean;
  /**
   * Does the route require JSON from the model? Free-text features (and
   * the pantry scan, which parses leniently to []) treat any text as a
   * valid answer, so "malformed JSON" is not a failure for them.
   */
  structured: boolean;
  /** The completion text the provider returns on success. */
  goodOutput: string;
  /** Did the route answer with its success shape? */
  isSuccess: (status: number, data: any) => boolean;
  /** Structured-output check on the route's success payload. */
  validate?: (data: any) => boolean;
  /**
   * What the route does today with a reply the provider cut off half way:
   * `shown` = the partial text goes out as a normal answer, `none-found` =
   * a normal answer with nothing in it, `refused` = an error response.
   * For Cheffy chat it's `refused` with PUBLIC_TASTE_TEST_ENABLED on (`aiAccounting.test.ts`).
   */
  whenCutOff: 'shown' | 'none-found' | 'refused';
  /** Approximate image tokens per call (eval cost estimate only). */
  imageTokens?: number;
}

const recipeJson = JSON.stringify({
  title: 'Synthetic Stew',
  summary: `A test stew. ${MARK.output}`,
  chefsnotes: '',
  preptime: '10 min',
  cooktime: '30 min',
  servings: '4',
  ingredients: ['2 cups beans', '1 onion'],
  directions: ['Simmer.', 'Serve.'],
  tags: ['Stew'],
  imageUrls: []
});

const dim = (score: number) => ({ score, label: 'Moderate', reason: `Synthetic ${MARK.output}` });
const nourishJson = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    gut: dim(6),
    protein: dim(5),
    realFood: dim(7),
    antiInflammatory: dim(5),
    bloodSugar: dim(6),
    immuneSupportive: dim(5),
    brainHealth: dim(4),
    heartHealth: dim(6),
    kidFriendly: dim(7),
    summary: `Synthetic summary ${MARK.output}`,
    ingredients: [
      {
        name: 'oats',
        signals: ['fiber'],
        contribution: 'gut',
        grams_estimate: 80,
        per100g: { kcal: 389, protein_g: 16.9, carbs_g: 66, fat_g: 6.9 },
        flags: {
          seed_oil: 'no',
          added_sugar: 'no',
          red_meat: 'no',
          breaded: 'no',
          fried: 'no',
          bone_in: 'no'
        }
      }
    ],
    improvements: ['Add berries.'],
    ...extra
  });

const MEAL_CANDIDATES = [
  { a: '30023:pk:salmon', title: 'Mediterranean Salmon', tags: ['dinner'], ingredients: ['salmon'] },
  { a: '30023:pk:pasta', title: 'Lemon Pasta', tags: ['dinner'], ingredients: ['pasta'] }
];

export const MEAL_PLAN_OUTPUT = JSON.stringify({
  meals: [
    { day: 'mon', slot: 'dinner', a: '30023:pk:salmon', title: 'Mediterranean Salmon', reason: 'Fits.' },
    { day: 'tue', slot: 'dinner', a: '30023:pk:pasta', title: 'Lemon Pasta', reason: 'Easy.' }
  ]
});

export const FEATURE_CASES: FeatureCase[] = [
  {
    id: 'cheffy-chat',
    structured: false,
    whenCutOff: 'shown',
    feature: 'cheffy-chat',
    load: () => import('../../../../routes/api/zappy/+server'),
    url: 'https://zap.cooking/api/zappy',
    nip98: true,
    body: () => ({
      mode: 'chat',
      prompt: `I have ${MARK.pantry} and avoid ${MARK.diet}. ${MARK.prompt}`,
      messages: [
        { role: 'user', content: `Earlier: ${MARK.prompt}` },
        { role: 'assistant', content: 'Earlier answer.' }
      ]
    }),
    goodOutput: `Try a bean stew. ${MARK.output}`,
    isSuccess: (s, d) => s === 200 && d.ok === true && typeof d.output === 'string'
  },
  {
    id: 'meal-plan',
    structured: true,
    whenCutOff: 'refused',
    feature: 'meal-plan',
    load: () => import('../../../../routes/api/zappy/meal-plan/+server'),
    url: 'https://zap.cooking/api/zappy/meal-plan',
    nip98: true,
    body: () => ({
      weekId: '2026-W34',
      days: ['mon', 'tue'],
      mealSlots: ['dinner'],
      strategy: 'fill-empty',
      candidates: MEAL_CANDIDATES,
      occupiedSlots: [],
      preferences: { notes: MARK.prompt, excludeIngredients: [MARK.diet] },
      prioritizePantry: true,
      pantryIngredients: [MARK.pantry]
    }),
    goodOutput: MEAL_PLAN_OUTPUT,
    isSuccess: (s, d) => s === 200 && d.ok === true,
    validate: (d) => !!d.plan && typeof d.plan === 'object'
  },
  {
    id: 'pantry-scan',
    structured: false,
    whenCutOff: 'none-found',
    feature: 'pantry-scan',
    load: () => import('../../../../routes/api/zappy/scan/+server'),
    url: 'https://zap.cooking/api/zappy/scan',
    nip98: true,
    body: () => ({ image: SYNTHETIC_IMAGE_B64 }),
    goodOutput: `["eggs", "milk", "${MARK.pantry}"]`,
    isSuccess: (s, d) => s === 200 && d.ok === true,
    validate: (d) => Array.isArray(d.ingredients) && d.ingredients.every((i: unknown) => typeof i === 'string'),
    imageTokens: 85
  },
  {
    id: 'photo-ask',
    structured: false,
    whenCutOff: 'shown',
    feature: 'photo-ask',
    load: () => import('../../../../routes/api/zappy/ask-photo/+server'),
    url: 'https://zap.cooking/api/zappy/ask-photo',
    nip98: true,
    body: () => ({ image: SYNTHETIC_IMAGE_B64, question: MARK.prompt }),
    goodOutput: `That is ribollita. ${MARK.output}`,
    isSuccess: (s, d) => s === 200 && d.ok === true,
    imageTokens: 765
  },
  {
    id: 'note-review',
    structured: false,
    whenCutOff: 'refused',
    feature: 'note-review',
    load: () => import('../../../../routes/api/zappy/note-review/+server'),
    url: 'https://zap.cooking/api/zappy/note-review',
    nip98: true,
    body: () => ({
      imageUrl: `https://img.example/${MARK.url}.jpg`,
      mode: 'recipe',
      noteText: MARK.prompt,
      noteId: 'ab'.repeat(32)
    }),
    goodOutput: `Synthetic Stew (from a photo)\n\nIngredients\n- beans\n${MARK.output}`,
    isSuccess: (s, d) => s === 200 && d.ok === true,
    imageTokens: 85
  },
  {
    id: 'recipe-extract (text)',
    structured: true,
    whenCutOff: 'refused',
    feature: 'recipe-extract',
    load: () => import('../../../../routes/api/extract-recipe/+server'),
    url: 'https://zap.cooking/api/extract-recipe',
    nip98: true,
    body: () => ({ type: 'text', textData: `Grandma's private stew ${MARK.prompt}. 2 cups beans.` }),
    goodOutput: '```json\n' + recipeJson + '\n```',
    isSuccess: (s, d) => s === 200 && d.success === true,
    validate: (d) => typeof d.recipe?.title === 'string' && Array.isArray(d.recipe?.ingredients)
  },
  {
    id: 'recipe-extract (url, public)',
    structured: true,
    whenCutOff: 'refused',
    feature: 'recipe-extract',
    load: () => import('../../../../routes/api/extract-recipe/public/+server'),
    url: 'https://zap.cooking/api/extract-recipe/public',
    nip98: false,
    body: () => ({ url: `https://recipes.example/${MARK.url}` }),
    goodOutput: recipeJson,
    isSuccess: (s, d) => s === 200 && d.success === true,
    validate: (d) => typeof d.recipe?.title === 'string'
  },
  {
    id: 'cookbook-intro',
    structured: false,
    whenCutOff: 'shown',
    feature: 'cookbook-intro',
    load: () => import('../../../../routes/api/cookbook-intro/+server'),
    url: 'https://zap.cooking/api/cookbook-intro',
    nip98: true,
    body: () => ({
      packTitle: `Private pack ${MARK.prompt}`,
      packDescription: 'Weeknight dinners.',
      recipeCount: 2,
      recipeTitles: ['Stew', 'Soup']
    }),
    goodOutput: `A warm little collection. ${MARK.output}`,
    isSuccess: (s, d) => s === 200 && d.success === true
  },
  {
    id: 'nourish-score',
    structured: true,
    whenCutOff: 'refused',
    feature: 'nourish-score',
    load: () => import('../../../../routes/api/nourish/+server'),
    url: 'https://zap.cooking/api/nourish',
    nip98: true,
    body: () => ({
      eventId: SYNTHETIC_RECIPE_EVENT.id,
      recipeEvent: SYNTHETIC_RECIPE_EVENT,
      title: `Private recipe ${MARK.prompt}`,
      ingredients: ['1 cup oats', `1 tbsp ${MARK.pantry}`],
      tags: ['breakfast'],
      servings: '2'
    }),
    goodOutput: nourishJson(),
    isSuccess: (s, d) => s === 200 && d.success === true,
    validate: (d) => typeof d.scores?.overall?.score === 'number'
  },
  {
    id: 'nourish-scan',
    structured: true,
    whenCutOff: 'refused',
    feature: 'nourish-scan',
    load: () => import('../../../../routes/api/nourish/scan/+server'),
    url: 'https://zap.cooking/api/nourish/scan',
    nip98: true,
    body: () => ({ text: `oatmeal with ${MARK.pantry}, ${MARK.prompt}` }),
    goodOutput: nourishJson({ quick_take: `Fiber-forward. ${MARK.output}` }),
    isSuccess: (s, d) => s === 200 && d.success === true,
    validate: (d) => typeof d.scores?.overall?.score === 'number'
  }
];

/** Env for a member request: everything configured, membership on. */
export function memberEnv(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    OPENAI_API_KEY: MARK.key,
    MEMBERSHIP_ENABLED: 'true',
    RELAY_API_SECRET: 'relay-secret',
    NOURISH_FLAGS: { kv: true },
    ...extra
  };
}

export function makeEvent(c: FeatureCase, env: Record<string, unknown>) {
  const request = new Request(c.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Nostr synthetic' },
    body: JSON.stringify(c.body())
  });
  return {
    request,
    platform: { env },
    getClientAddress: () => '203.0.113.7',
    url: new URL(c.url)
  };
}

// ─── Mock provider ─────────────────────────────────────────

export type ProviderMode =
  | 'success'
  | 'upstream-500'
  | 'image-400'
  | 'schema-400'
  | 'model-400'
  | 'context-400'
  | 'temperature-400'
  | 'rate-limit'
  | 'malformed'
  | 'cut-off'
  | 'empty'
  | 'network'
  | 'hang';

export const FAILURE_MODES: ProviderMode[] = [
  'upstream-500',
  'image-400',
  'rate-limit',
  'malformed',
  'empty',
  'network',
  'hang'
];

const SYNTHETIC_PAGE = `<html><head><meta property="og:image" content="https://recipes.example/stew.jpg"></head><body><h1>Synthetic Stew</h1><p>2 cups beans</p></body></html>`;

function jsonResponse(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

/** The part of a reply that arrives when the provider stops half way. */
export function cutInHalf(output: string): string {
  return output.slice(0, Math.floor(output.length / 2)).trimEnd();
}

/**
 * A `fetch` stand-in. Provider calls get `mode`'s behavior (provider
 * error bodies and network errors carry markers, to prove they are not
 * logged); any other URL is the synthetic recipe page.
 */
export function providerFetch(
  mode: ProviderMode,
  goodOutput: string,
  usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://api.openai.com/')) {
      return new Response(SYNTHETIC_PAGE, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    const upstreamError = (message: string, code: string | null = 'server_error', param: string | null = null) => ({
      error: { message: `${MARK.upstream} ${message}`, type: 'invalid_request_error', code, param }
    });
    switch (mode) {
      case 'success':
        return jsonResponse(200, {
          choices: [{ message: { content: goodOutput }, finish_reason: 'stop' }],
          usage
        });
      case 'upstream-500':
        return jsonResponse(500, upstreamError(`failed on "${MARK.prompt}"`));
      case 'image-400':
        return jsonResponse(400, upstreamError(`Error while downloading https://img.example/${MARK.url}.jpg`, 'invalid_image_url'));
      // Shaped like OpenAI's real errors: the structured `param` / `code`
      // fields are what the adapter classifies on.
      case 'schema-400':
        return jsonResponse(
          400,
          upstreamError("Invalid schema for response_format 'generated_meal_plan'", null, 'response_format')
        );
      case 'model-400':
        return jsonResponse(400, upstreamError('The model `gpt-x` does not exist', 'model_not_found', 'model'));
      case 'context-400':
        // Mentions json_schema in the text on purpose: the structured
        // fields must win over the message.
        return jsonResponse(
          400,
          upstreamError(
            "This model's maximum context length is 128000 tokens (json_schema included)",
            'context_length_exceeded',
            'messages'
          )
        );
      case 'temperature-400':
        return jsonResponse(
          400,
          upstreamError("Unsupported value: 'temperature' does not support 0.4", 'unsupported_value', 'temperature')
        );
      case 'rate-limit':
        return jsonResponse(429, upstreamError('Rate limit reached', 'rate_limit_exceeded'));
      case 'malformed':
        return jsonResponse(200, { choices: [{ message: { content: `not json ${MARK.output} {` } }] });
      // Not in FAILURE_MODES: the call succeeds, and the partial text comes back.
      case 'cut-off':
        return jsonResponse(200, {
          choices: [{ message: { content: cutInHalf(goodOutput) }, finish_reason: 'length' }],
          usage
        });
      case 'empty':
        return jsonResponse(200, { choices: [{ message: { content: '' } }] });
      case 'network':
        throw new TypeError(`connect ECONNREFUSED ${MARK.upstream}`);
      case 'hang':
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException(`aborted ${MARK.upstream}`, 'AbortError'))
          );
        });
    }
  };
}
