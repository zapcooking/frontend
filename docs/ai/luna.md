# gpt-6-luna (Phase 2)

Status: **adapter support only.** No feature defaults to Luna, no environment sets an
override, and no live Luna call has been made. Defaults stay `gpt-4.1-mini` (Cheffy chat,
meal plan) and `gpt-4o-mini` (everything else).

## What the adapter sends

`openAiModelProfile(model)` in `src/lib/server/ai/providers/openai.ts` picks the body shape.
`gpt-6-luna` and dated snapshots `gpt-6-luna-YYYY-MM-DD` get the Luna profile; every other
model, including both defaults, gets the unchanged Phase 1 body (tests pin it byte for byte).

| Key | Default models | gpt-6-luna |
|---|---|---|
| Output cap | `max_tokens` | `max_completion_tokens` (same value) |
| `reasoning_effort` | absent | `"none"` |
| `temperature` | forwarded when the route sets one | **dropped** |
| `top_p`, penalties, `logprobs`, `n` | never sent | never sent |
| `messages`, image parts (`image_url` + `detail`) | unchanged | unchanged |
| `response_format` (`json_schema` strict / `json_object`) | unchanged | unchanged |

Why each Luna choice:

- **`max_completion_tokens`.** The Chat Completions reference deprecates `max_tokens` in
  its favor and counts reasoning tokens against it. With `reasoning_effort: "none"`, the
  existing per-route caps should be enough; smoke test S3 checks this.
- **`reasoning_effort: "none"`.** Luna's documented default is `medium`. Every current
  feature was tuned on non-reasoning models. Hidden reasoning tokens would add latency and
  cost to each call and use up the output cap.
- **No `temperature`.** OpenAI's Luna model page and the Chat Completions reference
  (read 2026-12-13) don't say whether Luna accepts `temperature` or other sampling
  parameters, with or without `reasoning_effort: "none"`. Third-party reports conflict: some
  say values are accepted at `none`, others say Luna always returns 400. Forwarding a
  legacy `temperature` without that answer could break every route that sets one. So the
  value is dropped, and Luna samples at its default. Flip `forwardsTemperature` in the Luna
  profile only after smoke test S2 shows that Luna accepts the values the routes send:
  0.3, 0.4 and 0.7.

## Per-feature preview overrides

Each feature switches on its own with `AI_<FEATURE>_MODEL=gpt-6-luna`. No other code
change or provider change is needed:

| Feature | Override |
|---|---|
| Cheffy chat | `AI_CHEFFY_CHAT_MODEL` |
| Meal plan | `AI_MEAL_PLAN_MODEL` |
| Pantry scan (photo) | `AI_PANTRY_SCAN_MODEL` |
| Photo ask (photo) | `AI_PHOTO_ASK_MODEL` |
| Note review (photo) | `AI_NOTE_REVIEW_MODEL` |
| Recipe extract (text/URL/image) | `AI_RECIPE_EXTRACT_MODEL` |
| Cookbook intro | `AI_COOKBOOK_INTRO_MODEL` |
| Nourish score | `AI_NOURISH_SCORE_MODEL` |
| Nourish scan | `AI_NOURISH_SCAN_MODEL` |

Where to set them: these are plain vars, so they go in `wrangler.jsonc` under
`env.preview.vars` and never in the Pages dashboard, which is for secrets only. Preview
vars don't inherit, so each one has to be listed there. Note that staging uses the
preview environment, so a preview override also moves staging traffic. Add overrides in
their own small PR, one feature or a few at a time, and only after the synthetic smoke
tests for those features pass. Removing the line rolls the feature back to its default.
Production (top-level `vars`) changes only through a separate, explicitly approved PR.

`AI_<FEATURE>_DISABLED=true` stays available as the emergency off switch.

## Synthetic smoke tests before any production traffic

The mocked suites (`src/lib/server/ai/eval/lunaCallSites.test.ts` and
`providers/openai.test.ts`) prove the wiring: each of the nine call sites sends a
Luna-shaped body with identical content and keeps its response contract. They cannot prove
that OpenAI accepts that body, or that Luna's answers are any good. That takes live calls,
which are **paid** and need explicit approval. Use synthetic inputs only: no member
content, no production data, and a key or project set aside for the test.

| # | Check | Pass criterion |
|---|---|---|
| S1 | Body acceptance, one minimal call per feature shape (text, strict `json_schema`, `json_object`, image `data:` URL with `detail`, image https URL) | HTTP 200 for each. A 400 is classified (`response_format_rejected` vs `invalid_request`), its `param` is recorded, and the feature does not move. |
| S2 | Sampling parameters at `reasoning_effort: "none"`: `temperature` at 0.3, 0.4, 0.7 (and 0) | Record accept or reject per value. Flip `forwardsTemperature` only if all route values are accepted. |
| S3 | Output caps: each feature's `maxOutputTokens` with its synthetic fixture | No truncation (`finish_reason` is `stop`). Usage shows near-zero reasoning tokens. |
| S4 | Structured output: meal plan (strict schema), Nourish score and scan (8 core dimensions, 0–10), recipe extract | 20 runs per feature on the synthetic fixtures. 100% pass the route's own validator; for Nourish that means `hasValidCoreScores`. |
| S5 | Vision: pantry scan, photo ask, note review on synthetic food photos | Answers are relevant, and an unreadable image still maps to `image_unreadable`. |
| S6 | Cheffy chat tone and safety on a fixed synthetic prompt set, compared side by side with `gpt-4.1-mini` | Seth signs off on the comparison. |
| S7 | Latency and cost: p50/p95 duration and tokens from the `[ai]` lines, compared with the current defaults | Within the feature timeouts (30–90s), and cost is recorded. |
| S8 | Privacy: run the S1–S5 calls through a preview deployment and read its logs | Only the allow-listed `[ai]` fields appear. No prompt, output, image or URL text. |

Write down the results (status codes, recorded `param`s, pass rates) in the PR that adds
the preview override for a feature. A feature moves to production only after its preview
run is clean and Seth approves it.

## Out of scope here

- The Cloudflare request-signal flag (`enable_request_signal`), which goes in a separate
  change.
- Tinfoil, self-hosted models and other providers.
- Any production default or environment change.
