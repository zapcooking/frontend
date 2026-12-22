# AI architecture

Status: **Phase 1 (implemented on `feat/ai-provider-abstraction`).** Sections marked
*Future* are proposals, not shipped capabilities. Zap Cooking does **not** offer
confidential inference or fully private AI today: every AI feature sends its input
to OpenAI's standard API.

## Before Phase 1

Nine places called `https://api.openai.com/v1/chat/completions` with `fetch`, each
building its own request, reading `OPENAI_API_KEY` its own way, hard-coding its model,
and logging failures its own way. Several logged raw provider error bodies, raw model
output (pantry contents, Nourish analyses) or whole exception objects.

## Now

```
route (+server.ts)                 business logic: NIP-98, membership, rate limit,
  │                                 trial / credit accounting, prompt, response shape
  │  createAiClient(platform)
  ▼
src/lib/server/ai/                 server-only (SvelteKit refuses $lib/server in client code)
  client.ts     check(feature) / generate(request) → AiResult (never throws)
  config.ts     per-feature provider · model · timeout · disable switch (+ env overrides)
  json.ts       generateJson (parse + optional JSON-schema check), stripCodeFences
  errors.ts     AiError: normalized category, content-free by construction
  privacy.ts    the single allow-listed [ai] log line; safeErrorSummary()
  types.ts      provider-neutral request/response types
  providers/
    openai.ts   the only code that knows OpenAI's wire format and URL
```

The boundary is deliberate: **routes own business logic, the client owns inference.**
A route decides who may call, whether a trial sample or paid credit is spent, and
what the response looks like. The client decides nothing about any of that; it
resolves configuration, makes at most one provider request, and reports how it went.

### Guarantees of `generate()`

| Guarantee | How |
|---|---|
| Explicit provider routing | The feature's configured provider is used or the call fails `not_configured`. There is no fallback list, so a request can never be re-routed to a provider with weaker privacy. |
| At most one provider request | No retries anywhere in the client or adapter. The only second call in the codebase is meal-plan's `json_schema → json_object` fallback, limited to an explicit `response_format_rejected` (HTTP 400 whose structured `param` is `response_format`, or a known schema error `code`). Unknown model, context length, temperature, rate limit, 5xx, network, timeout and cancellation are never retried. The retry inherits the first attempt's absolute `deadlineAt` and signal; if the budget is spent or the caller has gone, no second request is made. |
| Always a timeout | Feature default (below), `AI_<FEATURE>_TIMEOUT_MS`, or `request.timeoutMs`. Raced against the provider call, so even an adapter that ignores its signal cannot hold a request past the deadline. |
| Cancellation | `request.signal`; distinguished from timeout (`cancelled` vs `timeout`). A completion that arrives after the caller's signal aborted is still `cancelled`, so a route never charges for a reply nobody receives. |
| Safe failure | Returns `{ ok: false, error: AiError }`; never throws for provider trouble, so a route's catch-all can't leak a message or skip accounting cleanup. |
| No content in logs | See [privacy.md](./privacy.md). |

### Normalized error categories

`not_configured`, `disabled`, `timeout`, `cancelled`, `rate_limited`, `auth`,
`invalid_request`, `response_format_rejected`, `image_unreadable`, `upstream`, `network`, `empty_response`,
`invalid_output`. Each route maps categories onto the exact responses it returned
before Phase 1 (see call-site table).

### Replies that were cut off

When the provider stops before a reply is finished, `result.meta.cutOff` is `length` (it
reached `maxOutputTokens`) or `filter` (its content filter dropped part of the reply), and the
`[ai]` line ends with `cut_off=…`. The call is still `ok: true` when some text arrived. The
client only reports it. Two routes act on it: `note-review`, and Cheffy chat while
[Taste Test](../taste-test.md) is on (`PUBLIC_TASTE_TEST_ENABLED`):

| Feature | With a reply cut off part way |
|---|---|
| `cheffy-chat`, Taste Test on | An error, for members too. A free message isn't counted when our length limit caused it. When the content filter did, it's given back at most three times a day, sharing the limit for leaving early (`releaseAfterLeaving`), because a cook could set it off again and again. |
| `cheffy-chat`, Taste Test off | The partial text is shown as a finished answer. A free message is counted. |
| `photo-ask`, `cookbook-intro` | The partial text is shown as a finished answer. |
| `note-review` | An error, for members too. A paid credit is given back. |
| `pantry-scan` | The list never closes, so it answers "ok" with no ingredients. |
| `meal-plan`, `recipe-extract`, `nourish-score`, `nourish-scan` | The JSON doesn't parse, so the route answers with its usual error. |

A reply with no finish reason, or one we don't know, has no mark and counts as finished.

`aiRoutes.privacy.test.ts` checks each row (`whenCutOff` in `eval/featureCases.ts`), and
`aiAccounting.test.ts` checks Cheffy chat with Taste Test on. It and `noteReview.test.ts` check the
photo review credit.

To see how often it happens, count the `[ai]` lines for a feature with and without `cut_off`, by
unique `id` (a JSON feature can log two lines for one call). `tokens_max` is the reply limit the
route asked for, so it tells photo review comments (600) from recipes (1,200).

## Call sites (verified on this branch)

All nine model call sites, plus the four routes that reach a model through a shared
pipeline. Every one now goes through `createAiClient`.

| Feature id | Entry point(s) | Auth / access | Rate limit | Accounting | Model (default) | max tokens · temp | Output | Timeout |
|---|---|---|---|---|---|---|---|---|
| `cheffy-chat` | `POST /api/zappy` | NIP-98; tri-state membership, fails closed (503 on unknown); non-members get the 3-message text trial | — (trial quota) | Trial: reserve → finish on success; release in `finally` on any failure (D1 `SCHEDULER_DB`) | gpt-4.1-mini | 2048 (700 trial, 2048 with Taste Test on) · 0.8 (0.3 format) | text, multi-turn | 45s (unchanged) |
| `meal-plan` | `POST /api/zappy/meal-plan` | NIP-98; membership fails open on outage | per-IP 10/h, 30/d | — | gpt-4.1-mini | 1800 · 0.4 | strict `json_schema`; `json_object` fallback on 400 | 60s |
| `pantry-scan` | `POST /api/zappy/scan` | NIP-98; fails open (#512) | per-IP 8/h, 30/d | — | gpt-4o-mini | 500 · 0.3 | image (low) → JSON array, lenient parse | 60s |
| `photo-ask` | `POST /api/zappy/ask-photo` | NIP-98; fails closed | per-pubkey 8/h, 30/d | — | gpt-4o-mini | 1200 · 0.7 (0.4 alt text) | image (high) → text | 60s |
| `note-review` | `POST /api/zappy/note-review` | NIP-98; fails closed; non-members spend 21-sat credits | per-pubkey 8/h, 30/d | Credit spent only after a successful draft (`GATED_CONTENT` KV) | gpt-4o-mini | 600 / 1200 · 0.8 / 0.4 | https image URL (provider fetches) → text | 60s |
| `recipe-extract` | `src/lib/parseRecipe.server.ts`, called by `POST /api/extract-recipe` (image/text: NIP-98 + membership fail-open; url: free) and `POST /api/extract-recipe/public` (anonymous url) | see left | url paths per-IP 8/h, 30/d | — | gpt-4o-mini | 4096 · 0.3 | text/image → fenced JSON | 90s |
| `cookbook-intro` | `POST /api/cookbook-intro` | NIP-98; fails closed on misconfig, open on outage | — | — | gpt-4o-mini | 220 · 0.6 | text | 30s |
| `nourish-score` | `src/lib/nourish/scoringEngine.server.ts`, called by `POST /api/nourish` (NIP-98, fails closed) and `POST /api/admin/nourish/rescore` (admin NIP-98) | see left | — | Publishes the Nourish event (unchanged) | gpt-4o-mini | 4000 · 0.3 | fenced JSON | 90s |
| `nourish-scan` | `POST /api/nourish/scan` | NIP-98; fails closed | — | — | gpt-4o-mini | 2000 · 0.3 | text or image → fenced JSON | 60s |

Client callers (unchanged contracts): `cheffyChat.ts`, `routes/cheffy`, `CheffyMessenger`,
`mealplan/cheffyPlanClient.ts`, `NourishModal.svelte`, `routes/nourish`, `routes/souschef`,
`ExportCookbookModal.svelte`, and the Android/iOS apps, which call the same endpoints.

Other files inspected, **no model calls**: `cheffyPrompt.server.ts` (prompts only; now
holds no model choice), `src/lib/mealplan/*` (deterministic generation, schema, grocery
generation), `groceryService.ts`, `plannerService.ts`, `pantryService.ts` (Nostr
storage; see the grocery finding in [privacy.md](./privacy.md)). No other provider SDKs
or endpoints exist in `src/`, `workers/`, `members-relay/` or `scripts/`. The only
AI dependency is `fetch`; there is no AI SDK in `package.json`.

## Configuration

Defaults live in `AI_FEATURE_DEFAULTS` (`src/lib/server/ai/config.ts`). All overrides
are optional env vars, read from the Cloudflare runtime binding first, then
`$env/dynamic/private` (local `.env`), the same precedence the routes always used.

| Variable | Effect |
|---|---|
| `OPENAI_API_KEY` | Provider credential (unchanged name). Missing → `not_configured` (routes keep their old 500). |
| `AI_DISABLED=true\|false` | `true`: every AI feature off → routes answer 503. `false`/unset: no effect. |
| `AI_<FEATURE>_DISABLED=true\|false` | One feature off. Only `true`/`false` (case-insensitive); any other value fails closed as a config error. |
| `AI_<FEATURE>_MODEL` | Model override, `[A-Za-z0-9._:/-]`, ≤100 chars. |
| `AI_<FEATURE>_PROVIDER` | Provider override. Only `openai` exists. |
| `AI_<FEATURE>_TIMEOUT_MS` | 1000–300000. |

`<FEATURE>` = `CHEFFY_CHAT`, `MEAL_PLAN`, `PANTRY_SCAN`, `PHOTO_ASK`, `NOTE_REVIEW`,
`RECIPE_EXTRACT`, `COOKBOOK_INTRO`, `NOURISH_SCORE`, `NOURISH_SCAN`.

An override that doesn't parse **fails closed** (`not_configured`, the key name is
logged). Phase 1 sets none of these in any environment.

### Model-specific request bodies

The OpenAI adapter shapes the body per model (`openAiModelProfile`). The defaults get the
Phase 1 body unchanged. `gpt-6-luna` gets `max_completion_tokens`, `reasoning_effort:
"none"` and no `temperature`. See [luna.md](./luna.md).

## Known limitations

- **Leaving stops the AI call, on Cloudflare only.** Photo review, Cheffy chat and meal
  plans pass `request.signal`, which fires when the visitor leaves because of the
  `enable_request_signal` flag in `wrangler.jsonc`. The provider call is aborted, and a
  photo credit or free message is given back. `finishAfterLeaving` keeps the request going
  for that; if it's cut off anyway, the hold ends after five minutes. Only three free
  messages a day are given back per account, since the stopped call still cost something.
  Every attempt also counts toward the request limits. (The SvelteKit node adapter aborts
  the signal only before the body is read.)
- **No cross-isolate duplicate suppression.** Protection is structural (one call, no
  retries, trial request IDs). Coalescing identical in-flight prompts across users was
  rejected: sharing a response between users would itself be a privacy leak.
- **JSON-schema validation is available, not enforced.** `generateJson({ schema })` works
  and is tested; production routes keep their existing, more lenient validators so
  behavior does not move. Enforcing it for meal-plan is a Phase 2 decision.
- **No streaming.** Time-to-first-byte is instrumented (`ttfb_ms`, response headers), but
  completions are non-streaming, so it is close to total duration.
- **Provider-specific error copy remains** in a few legacy responses (`'OpenAI API key not
  configured'`) to keep response bodies byte-compatible.

## Future architecture (evaluation only; nothing below is implemented)

The client was shaped so each of these is an adapter or a new call path, not a rewrite of
feature routes. Each needs its own threat model and founder approval.

| Option | Fit | Notes |
|---|---|---|
| **Tinfoil confidential inference** | `providers/tinfoil.ts` behind the same `AiProviderAdapter`; selected per feature with `AI_<FEATURE>_PROVIDER`. | The privacy claim rests on attestation: the adapter must verify the enclave attestation (or use Tinfoil's verifying client) before sending, and fail closed if it can't. Open-weight models only, so prompt/quality re-baselining per feature is required. Image support varies by model. |
| **OpenAI-compatible self-hosted endpoint** | A generic `providers/openaiCompatible.ts` (same wire format, configurable base URL). | Deliberately **not** done in Phase 1: a base-URL env var would let configuration silently move traffic to an unvetted host. Add only with an allow-list of hosts and an explicit privacy tier per provider. |
| **llama.cpp** | Its `llama-server` speaks the OpenAI-compatible API, so it lands via the adapter above, server-side; or client-side via WASM/WebGPU builds. | Workers cannot run it; it needs a separate host, or the user's device. |
| **NostrFace / NIP-35 kind 2003** | Model distribution: a client resolves a model artifact via a kind-2003 torrent event, verifies its hash, and loads it locally. | Pairs with on-device inference. Needs signed provenance (trusted publisher pubkeys), size budgets, and a story for devices that cannot run it. No server change needed. |
| **Encrypted taste profile (kind 30078 + NIP-44)** | Already specified in `docs/my-kitchen-spec.md` §6: client-side computation, self-encrypted, d-tag `taste-profile`. | If a server-side model ever uses it, the client must decrypt and send only the minimum fields per request. It must never be stored server-side, and the request must say so in the privacy docs. |
| **Client-side agent orchestration** | The agent loop runs in the client: it reads the user's encrypted kitchen data locally and calls tools (planner, grocery, pantry) through the existing services, with the model local or behind an attested provider. | Keeps "nobody else can read it" true by construction. Server routes stay as stateless, single-shot tools; persistent memory never lives on our servers. |

The types are already provider-neutral (no OpenAI shapes outside `providers/openai.ts`)
and contain no server-only dependencies, so a future browser-side client can reuse
`types.ts`, `json.ts` and the error categories.
