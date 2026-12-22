# Adding or changing an AI provider

Phase 1 ships one provider (`openai`). This is the checklist for adding another one,
and for the everyday changes (model, timeout, kill switch) that need no code at all.

## Everyday changes (no code)

| Task | Do this |
|---|---|
| Change one feature's model | Set `AI_<FEATURE>_MODEL`: a plain var, so in `wrangler.jsonc` (`env.preview.vars` for preview/staging, top-level `vars` for production; never the Pages dashboard, which holds secrets only), or `.env` locally. Or edit `AI_FEATURE_DEFAULTS` in `src/lib/server/ai/config.ts` (one line). For gpt-6-luna, follow [luna.md](./luna.md). |
| Switch a feature off | `AI_<FEATURE>_DISABLED=true` → that route answers 503 before any work. |
| Switch all AI off | `AI_DISABLED=true`. |
| Loosen or tighten a timeout | `AI_<FEATURE>_TIMEOUT_MS` (1000–300000). |

Invalid values fail closed, and the key name is logged as `[ai] invalid configuration`.
Changing production env vars is a deploy decision: none were changed in Phase 1.

## Adding a provider

1. **Write the adapter.** `src/lib/server/ai/providers/<id>.ts` exporting a factory that
   returns an `AiProviderAdapter`:
   ```ts
   { id: '<id>', credentialEnv: '<ID>_API_KEY', send(call: ProviderCall): Promise<ProviderOutcome> }
   ```
   - Translate `AiMessage` / `AiContentPart` / `AiResponseFormat` to the provider's wire format.
   - Make **exactly one** HTTP request, passing `call.signal`.
   - Return `{ ok: true, text, usage?, httpStatus, ttfbMs, requestChars }`, or
     `{ ok: false, category, httpStatus?, ... }`.
   - Set `cutOff: 'length' | 'filter'` when the provider says it stopped before the reply was
     finished. Leave it out when it finished, or when it didn't say.
   - Classify failures into the `AiErrorCategory` set. Read the provider's error body only
     to classify it. **Never return, store or log its text**: provider errors echo input.
   - Resolve `fetch` per call (`fetchImpl ?? fetch`), so tests that stub the global see it.
2. **Register it.** Add the id to `AI_PROVIDERS` in `types.ts` and the factory to
   `defaultProviders()` in `client.ts`.
3. **Decide its privacy tier and write it down** in `privacy.md`: what the provider can
   see, its retention, whether it trains on our data, attestation (if any). A provider
   with no written tier must not be selectable.
4. **Select it per feature.** `AI_<FEATURE>_PROVIDER=<id>`, or change the default in
   `AI_FEATURE_DEFAULTS`. Never add a fallback list: if the selected provider is
   unavailable the call fails, by design.
5. **Re-baseline.** Run `pnpm ai:eval` (mocked) for payload sizes and failure handling;
   then a separately approved real-inference benchmark on synthetic data only, per
   feature, comparing structured-output validity and quality against the current model.
6. **Tests.** Copy `providers/openai.test.ts`: body mapping, error classification table,
   empty/unreadable responses, "never returns provider error text". Then run the
   cross-route suite (`aiRoutes.privacy.test.ts`) with the new provider selected.

## What a route must do

```ts
const ai = createAiClient(platform);
const unavailable = ai.check('my-feature');            // before reading the body, as before
if (unavailable) return json({...}, { status: unavailable.category === 'disabled' ? 503 : 500 });

// ...auth, membership, rate limit, trial/credit reservation (unchanged, route-owned)...

const result = await ai.generate({ feature: 'my-feature', messages, maxOutputTokens: 600, temperature: 0.4 });
if (!result.ok) { /* map result.error.category to this route's existing response */ }
if (result.meta.cutOff) { /* result.text is only part of the reply: decide whether to use it */ }
// spend credits / finish trials ONLY after this point
```

- Add a new feature id to `AI_FEATURES` and `AI_FEATURE_DEFAULTS`, and a case to
  `src/lib/server/ai/eval/featureCases.ts`. The privacy sweep and eval pick it up
  automatically.
- Log with `safeErrorSummary(err)`, never the error object or any request/response value.
- Don't import from `providers/*` in a route.

## Rollback

Phase 1 is a pure refactor plus logging changes. To roll back, revert the PR's merge
commit. No data, schema, Nostr event or env var changes need undoing. To stop using AI
without a deploy: `AI_DISABLED=true` (or per feature), which only works once this PR is
deployed.
