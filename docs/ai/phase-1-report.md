# Phase 1 report: provider-independent AI infrastructure and privacy hardening

Branch `feat/ai-provider-abstraction` · 2026-12-13 · Draft PR, not merged, not deployed.

## 1. Executive summary

All nine AI model call sites (and the four routes that reach a model through a shared
pipeline) now go through one server-only client, `src/lib/server/ai`. Model, timeout,
provider and an on/off switch are configured per feature in one place. Production
behavior is unchanged: same models (gpt-4.1-mini, gpt-4o-mini), same prompts,
temperatures, token limits, request bodies on the wire, response contracts, auth,
membership, rate limits, trial and credit accounting. The pre-existing route tests pass
unmodified (one test changed only the `parseRecipe` call signature). Sensitive content
was removed from AI-path logging, and a cross-route test suite with privacy markers keeps
it out. 251 new tests; `pnpm check` and `pnpm build` match the baseline.

Zap Cooking still sends AI inputs to OpenAI's standard API. Phase 1 does **not** provide
confidential inference.

## 2. Architecture decisions

| Decision | Why |
|---|---|
| `src/lib/server/ai/` (not `*.server.ts` files) | SvelteKit refuses to bundle `$lib/server` into client code, so the credential path can't leak by import. |
| `generate()` returns a result union, never throws | Routes have catch-alls that used to echo `error.message` to clients and log whole errors. A union forces explicit mapping and can't skip accounting cleanup. |
| Category-only `AiError` | Serialization-proof: nothing content-bearing exists on the object to leak. |
| No retries, no fallback provider | A retry is a second bill (and for trials/credits, a risk of a second charge); a fallback could route to a weaker-privacy provider. |
| Adapter keeps the exact OpenAI request shape | Zero wire diff, so existing tests act as compatibility tests. |
| Invalid config overrides fail closed | A typo must not move traffic. |
| Timeouts on every feature | Previously only Cheffy chat had one (45s, kept). Others get 30–90s ceilings sized to their output limits. |
| `check()` before reading the body | Preserves each route's old "key not configured" ordering and response. |
| Route-owned business logic | Auth, membership, rate limit, trial/credit stay in routes; the client knows nothing about users. |

## 3. Files changed

**New:** `src/lib/server/ai/{index,types,errors,config,client,json,privacy}.ts`,
`providers/openai.ts`; tests `config.test.ts`, `client.test.ts`, `json.test.ts`,
`privacy.test.ts`, `providers/openai.test.ts`, `aiRoutes.privacy.test.ts`,
`aiAccounting.test.ts`; eval `eval/{featureCases,pricing}.ts`, `eval/aiEval.test.ts`;
`docs/ai/{architecture,provider-integration,privacy,phase-1-report}.md`.

**Migrated:** `routes/api/zappy/+server.ts`, `zappy/meal-plan`, `zappy/scan`,
`zappy/ask-photo`, `zappy/note-review`, `cookbook-intro`, `nourish/scan`, `nourish`,
`admin/nourish/rescore`, `extract-recipe`, `extract-recipe/public`;
`lib/parseRecipe.server.ts` (signature `parseRecipe(ai, input)`),
`lib/nourish/scoringEngine.server.ts` (signature `runScoringPipeline(ai, input)`),
`lib/cheffyPrompt.server.ts` (`CHEFFY_VISION_MODEL` now mirrors config),
`routes/api/nourish/membershipCheck.ts` (log sanitizing).

**Other:** `lib/parseRecipe.server.test.ts` (call signature only), `package.json`
(`ai:eval` script; version bump by the pre-commit hook).

## 4. Call-site migration status

| Feature | Site | Status |
|---|---|---|
| cheffy-chat | `api/zappy` | ✅ migrated |
| meal-plan | `api/zappy/meal-plan` | ✅ migrated (fallback narrowed, see §10) |
| pantry-scan | `api/zappy/scan` | ✅ migrated |
| photo-ask | `api/zappy/ask-photo` | ✅ migrated |
| note-review | `api/zappy/note-review` | ✅ migrated |
| recipe-extract | `parseRecipe.server.ts` (+ `extract-recipe`, `extract-recipe/public`) | ✅ migrated |
| cookbook-intro | `api/cookbook-intro` | ✅ migrated |
| nourish-score | `scoringEngine.server.ts` (+ `api/nourish`, `admin/nourish/rescore`) | ✅ migrated |
| nourish-scan | `api/nourish/scan` | ✅ migrated |

`grep api.openai.com src` (non-test) → only `providers/openai.ts`. No other AI
integrations exist in the repo (full inventory in [architecture.md](./architecture.md)).

### Intentional behavior changes (all on failure paths)

1. **Meal-plan fallback** retries with `json_object` only after an explicit
   `response_format_rejected` (classified from OpenAI's structured `error.param` /
   `error.code`; the upstream body is never logged). Unknown model, context length,
   temperature, 429, 5xx, network, timeout and cancellation make exactly one call. Both
   attempts share one absolute deadline; no retry if it's spent or the caller has gone.
   Before, it retried after any non-OK response.
2. **New timeouts** on the eight features that had none (30–90s).
3. **Nourish (score, scan, admin rescore):** output must contain all eight core
   dimensions, each with a finite score in 0–10 (0 is valid), before an overall score is
   computed (`$lib/nourish/scoreSheet.ts`). `{}`, unrelated objects, partial sheets,
   string or out-of-range scores, `null`, numbers and arrays are now "Failed to parse
   analysis" (500) and never reach the publisher. Before, they produced **all-zero
   scores that were published**.
4. **Network/timeout errors** in pantry scan, meal plan, ask-photo, note-review and Nourish scan
   now return the route's normal "couldn't analyze" message rather than the raw exception
   text (e.g. `fetch failed`). Status codes are unchanged.
5. **Disabled feature → 503** (new switch; no effect unless set). Disable switches accept
   only `true`/`false`; any other value is a config error and fails closed (500).
6. **Disconnects:** note review, Cheffy chat and meal-plan pass `request.signal`; a
   cancelled call (including a completion that lands after the cancel) answers 499/500
   without spending a credit or trial. Inert on Cloudflare today (see §9).
7. **Logs:** recipe-import failures log code + upstream status only; Nourish publisher and
   admin rescore logs carry no recipe identifiers, admin pubkey or reason.
6. Logging changes listed in [privacy.md](./privacy.md).

## 5. Privacy improvements

See [privacy.md](./privacy.md) for the full table. In short: no raw provider error bodies,
no model output, no provider messages quoting user URLs, no note ids, no recipe d-tags,
no IP-hash/host import trail, and no whole exception objects anywhere in the AI path. One
allow-listed `[ai]` line per call replaces them, with no user identifier in it. The grocery-tag
leak is documented with a migration proposal for a separate PR.

## 6. Test and build results

Local environment: Node **26.12.1** (the repo pins 22.x; Node 22 isn't installed on this
machine), pnpm 9.12.1.

| Command | Baseline (main @ 60da6f83) | This branch |
|---|---|---|
| `pnpm test` | 428/429 files, 5951/5974 tests | 436/437 files, 6202/6225 tests |
| failures | 23, all `startSectionSettings.test.ts` | the same 23, same file |
| `pnpm check` | 0 errors, 124 warnings | 0 errors, 124 warnings |
| `pnpm build` | n/a | ✅ exit 0 |

The 23 failures are the known Node 26 trap (`localStorage` undefined without
`--localstorage-file`); CI on Node 22 passes them. No new failures, errors or warnings.
Pre-existing AI route tests (scan, ask-photo, note-review, meal-plan, zappy auth/trial,
extract-recipe, nourish auth): all pass, with only the `parseRecipe` call signature changed.

**New tests (251):** config (defaults for all nine features, overrides, invalid → fail
closed, disable switches, env precedence); client (routing, overrides, missing
credential, disabled, unknown provider with no fallback, malformed requests, timeout incl.
signal-ignoring provider, feature default 45s, pre-aborted and mid-flight cancellation,
failure normalization, no retry, log line); OpenAI adapter (wire bodies, error
classification, usage, empty/unreadable bodies, never returns provider text); JSON
(fences, malformed, schema validation, empty vs invalid); privacy (`AiError`
serialization, `safeErrorSummary`, log allow-list); **cross-route sweep** (10 cases × success
+ 7 failure modes + disabled + missing key + 401 + 403, privacy markers); **accounting**
(trial samples and paid credits never spent on 500/400/429/empty/network/timeout/NOT_FOOD,
exactly one on success, disabled refuses before reserving).

### Eval baseline (`pnpm ai:eval`): MOCKED provider, synthetic data

`req_chars` is measured from the real route code. Tokens and cost are **estimates**
(~4 chars/token, 85 tokens per low-detail image and 765 per high-detail one, list prices in
`eval/pricing.ts`). Durations are harness overhead and are not reported as latency.
The ceiling column assumes the route's full `max_tokens` is generated.

| case | model | req_chars | est. tokens in | max_tokens | est. $ ceiling / call | structured valid | malformed rejected | timeout |
|---|---|---:|---:|---:|---:|---|---|---|
| cheffy-chat | gpt-4.1-mini | 3811 | 891 | 2048 | 0.0036 | free text | n/a | 500 |
| meal-plan | gpt-4.1-mini | 4714 | 1001 | 1800 | 0.0033 | ✅ | ✅ | 500 |
| pantry-scan | gpt-4o-mini | 1278 | 332 | 500 | 0.0004 | ✅ | lenient by design | 500 |
| photo-ask | gpt-4o-mini | 3314 | 1510 | 1200 | 0.0009 | free text | n/a | 500 |
| note-review | gpt-4o-mini | 3450 | 869 | 1200 | 0.0009 | free text | n/a | 500 |
| recipe-extract (text) | gpt-4o-mini | 1651 | 356 | 4096 | 0.0025 | ✅ | ✅ | 500 |
| recipe-extract (url) | gpt-4o-mini | 1746 | 379 | 4096 | 0.0025 | ✅ | ✅ | 500 |
| cookbook-intro | gpt-4o-mini | 829 | 171 | 220 | 0.0002 | free text | n/a | 502 |
| nourish-score | gpt-4o-mini | 13223 | 3147 | 4000 | 0.0029 | ✅ | ✅ | 500 |
| nourish-scan | gpt-4o-mini | 8086 | 1926 | 2000 | 0.0015 | ✅ | ✅ | 500 |

Every failure mode (provider 500, 429, network, empty) maps to the route's established
error status (500; cookbook-intro 502) with exactly one provider call. The synthetic
inputs are small, so real payloads will be larger: an imported recipe page reaches up to
15,000 characters of text.

**Not measured (needs approved real inference):** real latency and time to first token,
real token counts, quality, real error rates. Production `[ai]` log lines now record
duration, ttfb, request size and token counts per call, so a real baseline can come from
aggregate logs after deploy, with no extra tracking.

## 7. Remaining risks

- **Timeout ceilings** (30–90s) are new on eight features. A legitimately slow 4k-token
  Nourish or recipe extraction could now fail where it used to succeed slowly. The
  ceilings sit above expected generation time and can be raised per feature by env var.
- **Log volume:** one `[ai]` line per AI call (two when output fails parsing).
- **Signature changes** to `parseRecipe` / `runScoringPipeline`: internal only; all callers
  updated.
- **Node version:** verified on Node 26 locally; CI runs Node 22.
- Not verified against live OpenAI (by design: no paid calls). Wire compatibility rests
  on the unchanged request bodies, which the existing tests pin.

## 8. Rollback

Revert the PR's merge commit. No data, Nostr event, schema or env var changes are
involved. After deploy, AI can be switched off without a code change with
`AI_DISABLED=true` or `AI_<FEATURE>_DISABLED=true`.

## 9. Phase 2 readiness

| Area | Ready? |
|---|---|
| Add a provider as an isolated adapter | ✅ one file + registry entry; routes untouched |
| Per-feature provider/model switch | ✅ env or one-line default |
| Privacy guardrails for a new provider | ✅ sweep + adapter tests carry over |
| Confidential inference (Tinfoil) | ⚠️ needs an attestation-verifying adapter and open-weight quality re-baseline |
| Self-hosted / llama.cpp | ⚠️ needs a host allow-list design (deliberately not added) |
| Client-side / on-device inference | ⚠️ types are reusable; no browser client yet |
| Request cancellation on disconnect | ⚠️ wired in routes and tested locally; inert on Cloudflare until `enable_request_signal` (or compat date ≥ 2026-11-17) is adopted |

Recommended Phase 2 order: (1) decide on enabling `enable_request_signal` (a production
compatibility change; verify on a preview first);
(2) enforce JSON-schema validation for meal-plan; (3) grocery-tag migration (separate
PR, [privacy.md](./privacy.md)); (4) a Tinfoil adapter behind a per-feature flag, starting
with a text-only feature (cookbook-intro or Nourish scan), with an approved synthetic-data
benchmark.

## 10. Decisions requiring founder approval

1. **New timeout ceilings** (meal-plan, scans, photo, note-review 60s; recipe-extract and
   Nourish score 90s; cookbook-intro 30s). Keep, or tune?
2. **Meal-plan fallback narrowed** to schema rejections only (fewer duplicate paid calls).
3. **Nourish non-object outputs** now fail instead of publishing all-zero scores.
4. **Hostname logging on recipe-URL fetch failures**: dropped in review (code + status
   only). Loses "which sites block us" diagnostics.
5. **Admin rescore audit line**: reduced to action/outcome in review. If admin
   accountability is needed, it needs a restricted audit sink (not built).
6. **Dropped the public-import success log** (`ipHash` + `urlHost`); its `TODO(analytics)`
   would have built a per-user trail. OK to leave it dropped?
7. **Disabled feature → HTTP 503** with each route's existing copy. Mobile apps treat it
   as a generic error. OK?
8. **Enforcing JSON-schema validation** on meal-plan output (Phase 2; changes which bad
   outputs are rejected).
9. **Grocery `a`-tag migration** (separate PR; changes a Nostr event contract).
10. Legacy response copy that names the provider (`'OpenAI API key not configured'`) was
    kept for byte compatibility. Change it later?
