/**
 * End-to-end URL import route tests exercising the real `parseRecipe`
 * (including `blogRecipe.ts` structured-data parsing), real SSRF checks,
 * and real SQLite rate limits on both `/api/extract-recipe` and
 * `/api/extract-recipe/public`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateDatabase } from '../../../test/rateDatabase';
import { EXTRACT_ERROR_FALLBACK } from '$lib/extractErrors';
import { EXTRACT_URL_LIMITS } from '$lib/server/ai/rateLimits.server';
import { POST as EXTRACT } from './+server';
import { POST as EXTRACT_PUBLIC } from './public/+server';

const ENDPOINT = 'https://zap.cooking/api/extract-recipe';
const PUBLIC_ENDPOINT = 'https://zap.cooking/api/extract-recipe/public';
const RECIPE_URL = 'https://recipes.example/plum-cake';

const JSON_LD_PAGE = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
  {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: 'Plum Cake',
    description: 'Simple plum cake.',
    image: 'https://recipes.example/plum-cake.jpg',
    prepTime: 'PT15M',
    cookTime: 'PT45M',
    recipeYield: '8 servings',
    recipeIngredient: ['1 cup flour', '2 eggs', '6 plums'],
    recipeInstructions: ['Mix batter.', 'Top with plums and bake.']
  }
)}</script></head><body><p>Story</p></body></html>`;

const NON_RECIPE_PAGE = '<html><body><h1>About Us</h1><p>Just a contact page.</p></body></html>';

let db: ReturnType<typeof createRateDatabase>;
const fetchMock = vi.fn();

function makeEvent(
  body: Record<string, unknown>,
  opts: { url?: string; ip?: string; env?: Record<string, unknown> } = {}
) {
  const request = new Request(opts.url ?? ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    request,
    getClientAddress: () => opts.ip ?? '203.0.113.55',
    platform: {
      env: opts.env ?? {
        OPENAI_API_KEY: 'test-key',
        SCHEDULER_DB: db
      }
    }
  } as Parameters<typeof EXTRACT>[0];
}

function openAiCalls() {
  return fetchMock.mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes('api.openai.com')
  );
}

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createRateDatabase();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('URL import routes end-to-end: structured data + unchanged limits & fetch guards', () => {
  it('full JSON-LD recipe makes zero AI calls and still enforces EXTRACT_URL_LIMITS', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON_LD_PAGE, { status: 200, headers: { 'content-type': 'text/html' } })
    );

    for (let i = 0; i < EXTRACT_URL_LIMITS.perHour; i++) {
      const res =
        i % 2 === 0
          ? await EXTRACT(makeEvent({ type: 'url', url: RECIPE_URL }))
          : await EXTRACT_PUBLIC(makeEvent({ url: RECIPE_URL }, { url: PUBLIC_ENDPOINT }));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.recipe.title).toBe('Plum Cake');
      expect(data.recipe.ingredients).toEqual(['1 cup flour', '2 eggs', '6 plums']);
    }

    // Zero OpenAI calls across all full JSON-LD imports.
    expect(openAiCalls()).toHaveLength(0);

    // Next import from the same IP hits the unchanged hourly cap.
    const limitedAuthed = await EXTRACT(makeEvent({ type: 'url', url: RECIPE_URL }));
    expect(limitedAuthed.status).toBe(429);
    expect(limitedAuthed.headers.get('Retry-After')).toBe('3600');

    const limitedPublic = await EXTRACT_PUBLIC(
      makeEvent({ url: RECIPE_URL }, { url: PUBLIC_ENDPOINT })
    );
    expect(limitedPublic.status).toBe(429);
    expect(limitedPublic.headers.get('Retry-After')).toBe('3600');
  });

  it('refuses a page without a recipe with 400 NO_RECIPE_FOUND on both routes', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (String(url).includes('api.openai.com')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: 'About Us',
                    ingredients: [],
                    directions: []
                  })
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(NON_RECIPE_PAGE, {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    });

    const resAuthed = await EXTRACT(
      makeEvent({ type: 'url', url: 'https://recipes.example/about' })
    );
    expect(resAuthed.status).toBe(400);
    expect(await resAuthed.json()).toEqual({
      success: false,
      code: 'NO_RECIPE_FOUND',
      error: EXTRACT_ERROR_FALLBACK.NO_RECIPE_FOUND
    });

    const resPublic = await EXTRACT_PUBLIC(
      makeEvent({ url: 'https://recipes.example/about' }, { url: PUBLIC_ENDPOINT })
    );
    expect(resPublic.status).toBe(400);
    expect(await resPublic.json()).toEqual({
      success: false,
      code: 'NO_RECIPE_FOUND',
      error: EXTRACT_ERROR_FALLBACK.NO_RECIPE_FOUND
    });
  });

  it('keeps SSRF protection active before any fetch or parsing', async () => {
    const res = await EXTRACT_PUBLIC(
      makeEvent({ url: 'http://169.254.169.254/latest/meta-data/' }, { url: PUBLIC_ENDPOINT })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'UNSUPPORTED_URL',
      error: EXTRACT_ERROR_FALLBACK.UNSUPPORTED_URL
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when SCHEDULER_DB is unavailable even for a JSON-LD URL', async () => {
    const res = await EXTRACT_PUBLIC(
      makeEvent({ url: RECIPE_URL }, { url: PUBLIC_ENDPOINT, env: { OPENAI_API_KEY: 'test-key' } })
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ success: false, code: 'AI_UNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
